import OpenAI from 'openai';
import { AiAgentToolsService } from '../ai-agent-tools.service';
import { AiChatPromptService } from '../ai-chat-prompt.service';
import { AiLlmClientService } from '../ai-llm-client.service';
import { LoisPageContextInput } from '../ai-page-context';
import { WORKER_BRIEFS, toolsForNames, toolsForWorkers, type LoisWorker } from '../lois-workers';
import { STUDENT_TOOL_NAMES } from '../lois-workers';
import { collapseRepeatedParagraphs, mergeAssistantTurns } from '../lois-calendar-range';
import { stripDashboardBrushOff } from '../lois-reply-sanitize';
import { executeWrappedTool, planFromToolResult, truncateToolPayload, wrapAgoraTools } from './lois-tools';
import type { LoisChatTurn } from './lois-state';
import type { LoisStreamSink } from './lois-stream-sink';
import type { LoisThreadMemory } from '../lois-thread-memory';
import { formatThreadMemoryBlock } from '../lois-thread-memory';
import { fenceUntrusted } from '../untrusted-text';

const MAX_TURNS = 14;
/** How many repeats of an identical lookup before the tools are taken away. */
const MAX_REPEATED_TOOL_CALLS = 2;

export type WorkerLoopResult = {
  assistantText: string;
  planId: string | null;
  planKind: 'TIMETABLE' | 'SCHEME' | null;
  appliedPending: boolean;
};

export async function runLoisWorkerLoop(params: {
  worker: LoisWorker | 'student';
  llm: AiLlmClientService;
  chatPrompt: AiChatPromptService;
  agentTools: AiAgentToolsService;
  messages: LoisChatTurn[];
  userId?: string;
  schoolId?: string;
  userRole: string;
  conversationId: string | null;
  pageContext?: LoisPageContextInput | null;
  insightId?: string | null;
  sink: LoisStreamSink;
  toolNames?: readonly string[];
  workerBriefOverride?: string;
  threadMemory?: LoisThreadMemory | null;
  focusAsk?: string | null;
}): Promise<WorkerLoopResult> {
  const {
    worker,
    llm,
    chatPrompt,
    agentTools,
    messages,
    userId,
    schoolId,
    userRole,
    conversationId,
    pageContext,
    insightId,
    sink,
    toolNames,
    workerBriefOverride,
    threadMemory,
    focusAsk,
  } = params;

  const requestedNames = toolNames
    ? [...toolNames]
    : worker === 'student'
      ? [...STUDENT_TOOL_NAMES]
      : toolsForWorkers([worker]).map((t) => t.function.name);

  const allowedNames = await agentTools.filterLoisToolNames(requestedNames, {
    schoolId,
    userRole,
    userId,
    conversationId,
  });
  const toolDefs = toolsForNames(allowedNames);
  const attachedToolNames = toolDefs.map((t) => t.function.name);
  const otherDeskDrafted = (() => {
    let lastUser = -1;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i].role === 'user') {
        lastUser = i;
        break;
      }
    }
    if (lastUser < 0) return false;
    return messages
      .slice(lastUser + 1)
      .some((m) => m.role === 'assistant' && (m.content || '').trim());
  })();
  const workerBrief =
    workerBriefOverride ||
    (worker === 'student'
      ? `${WORKER_BRIEFS.pedagogy} If the latest user message does not ask for school data you lack, reply with no tool calls.`
      : `${WORKER_BRIEFS[worker]}${
          insightId ? ` The user asked about briefing insightId=${insightId}.` : ''
        }${
          otherDeskDrafted
            ? ' Another desk already drafted part of this reply. Answer only your job — keep your names, counts, and figures. Do not skip your part because a different class or topic was already mentioned.'
            : ''
        } If the latest user message does not ask for school data you lack, reply with no tool calls.`);

  const memoryBlock = formatThreadMemoryBlock(threadMemory);
  // Mixed message: the supervisor isolated the school clause, so ignore the rest of the turn.
  const quotedAsk = fenceUntrusted('user-clause', focusAsk, 2000);
  const focusLine = quotedAsk
    ? `Answer only this part of the latest message: ${quotedAsk}. Ignore the rest of that message — do not discuss it and do not apologise for skipping it.`
    : '';
  const briefWithFocus = focusLine ? `${focusLine}\n\n${workerBrief}` : workerBrief;
  const { systemPrompt } = await chatPrompt.getChatPrompt(messages, userId, schoolId, pageContext, {
    attachedToolNames,
    workerBrief: memoryBlock ? `${memoryBlock}\n\n${briefWithFocus}` : briefWithFocus,
  });

  const lastUserMessage =
    [...messages].reverse().find((m) => m.role === 'user' && m.content)?.content ?? null;
  const toolContext = {
    schoolId,
    userRole,
    userId,
    conversationId,
    userMessage: lastUserMessage,
  };

  // Register LangChain wrappers (execute path is executeWrappedTool below).
  wrapAgoraTools(toolDefs, agentTools, sink, toolContext);

  const openai = llm.getOpenai();
  const model = llm.getWorkerModel();
  const requestOpts = sink.abortSignal ? { signal: sink.abortSignal } : undefined;
  const currentMessages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    { role: 'system', content: systemPrompt },
    ...messages.map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content })),
  ];

  let assistantText = '';
  let planId: string | null = null;
  let planKind: 'TIMETABLE' | 'SCHEME' | null = null;
  let appliedPending = false;
  let turn = 0;
  // Guards against a model that keeps re-running the same lookup instead of
  // answering, which otherwise burns every turn and never replies.
  const toolResultsBySignature = new Map<string, Record<string, unknown>>();
  let repeatedToolCalls = 0;
  let toolsExhausted = false;

  while (turn < MAX_TURNS) {
    if (sink.abortSignal?.aborted) break;
    turn += 1;

    const stream = await openai.chat.completions.create(
      {
        model,
        messages: currentMessages,
        ...(toolsExhausted
          ? {}
          : {
              tools: toolDefs as OpenAI.Chat.Completions.ChatCompletionTool[],
              tool_choice: 'auto' as const,
            }),
        temperature: worker === 'pedagogy' || worker === 'student' ? 0.7 : 0.2,
        stream: true,
        stream_options: { include_usage: true },
      },
      requestOpts,
    );

    let content = '';
    const toolAcc: Record<number, { id: string; name: string; arguments: string }> = {};
    let finishReason: string | undefined;

    for await (const chunk of stream as AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>) {
      if (sink.abortSignal?.aborted) {
        try {
          (stream as { controller?: { abort: () => void } }).controller?.abort();
        } catch {
          // ignore
        }
        break;
      }
      if (chunk.usage) sink.recordUsage(chunk.usage);
      const choice = chunk.choices?.[0];
      if (choice?.finish_reason) finishReason = choice.finish_reason;
      const delta = choice?.delta;
      if (delta?.content) {
        content += delta.content;
        if (!sink.addEstimated(delta.content.length)) {
          try {
            (stream as { controller?: { abort: () => void } }).controller?.abort();
          } catch {
            // ignore
          }
          sink.send('error', {
            code: 'LOIS_CREDITS',
            title: 'Credit limit',
            message:
              'This reply used the credits available for this request. Add credits or upgrade your plan to continue.',
          });
          break;
        }
      }
      if (delta?.tool_calls) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index ?? 0;
          if (!toolAcc[idx]) toolAcc[idx] = { id: '', name: '', arguments: '' };
          if (tc.id) toolAcc[idx].id = tc.id;
          if (tc.function?.name) toolAcc[idx].name += tc.function.name;
          if (tc.function?.arguments) toolAcc[idx].arguments += tc.function.arguments;
        }
      }
    }

    const toolCalls = Object.values(toolAcc)
      .filter((t) => t.name)
      .map((tc, i) => ({
        ...tc,
        id: tc.id || `tool_${tc.name}_${i}`,
      }));

    if (toolCalls.length === 0) {
      const cleaned = stripDashboardBrushOff(content);
      if (cleaned) {
        const prevShown = assistantText;
        assistantText = collapseRepeatedParagraphs(mergeAssistantTurns(prevShown, cleaned));
        const toSend =
          !prevShown
            ? assistantText
            : assistantText.startsWith(prevShown)
              ? assistantText.slice(prevShown.length).replace(/^\n+/, '')
              : assistantText;
        if (toSend) sink.send('token', { token: toSend });
      }
      break;
    }

    currentMessages.push({
      role: 'assistant',
      content: content || null,
      tool_calls: toolCalls.map((tc) => ({
        id: tc.id,
        type: 'function' as const,
        function: { name: tc.name, arguments: tc.arguments || '{}' },
      })),
    });

    for (const tc of toolCalls) {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(tc.arguments || '{}') as Record<string, unknown>;
      } catch {
        args = {};
      }

      // Models sometimes re-ask the same question until the turn budget runs
      // out. Hand back the answer we already have and tell it to speak.
      const signature = `${tc.name}:${JSON.stringify(args)}`;
      const seen = toolResultsBySignature.get(signature);
      if (seen !== undefined) {
        repeatedToolCalls += 1;
        currentMessages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: truncateToolPayload(
            JSON.stringify({
              ...(seen as Record<string, unknown>),
              note: 'You already ran this exact lookup. Answer the user with what you have — do not call it again.',
            }),
          ),
        });
        continue;
      }

      const wrapped = await executeWrappedTool(
        tc.name,
        args,
        agentTools,
        sink,
        toolContext,
        tc.id,
      );
      const planned = planFromToolResult(tc.name, wrapped.data);
      if (planned) {
        planId = planned.planId;
        planKind = planned.planKind;
      }
      if (tc.name === 'apply_pending_plans') {
        const rec = wrapped.data as { applied?: unknown[]; error?: string } | null;
        if (rec && !rec.error && Array.isArray(rec.applied) && rec.applied.length > 0) {
          appliedPending = true;
          planId = null;
          planKind = null;
        }
      }
      toolResultsBySignature.set(
        signature,
        (wrapped.modelData ?? {}) as Record<string, unknown>,
      );
      currentMessages.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: truncateToolPayload(JSON.stringify(wrapped.modelData)),
      });
    }

    // It is going in circles. Take the tools away so the next pass must speak.
    if (repeatedToolCalls >= MAX_REPEATED_TOOL_CALLS) {
      toolsExhausted = true;
    }

    if (finishReason === 'stop' && toolCalls.length === 0) break;
  }

  if (!assistantText && !sink.abortSignal?.aborted && planId) {
    const note =
      'The previews are ready. Say apply all, or use Apply on the cards.';
    assistantText = note;
    sink.send('token', { token: note });
  }

  return { assistantText, planId, planKind, appliedPending };
}
