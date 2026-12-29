import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

/** One chat turn. The cap keeps a single message from flooding the prompt. */
export class BudChatDto {
  @IsString()
  @MaxLength(2000, { message: 'Keep a message under 2,000 characters' })
  message!: string;
}

/** The student's study notes and memory switch */
export class BudMemoryDto {
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @IsString({ each: true })
  @MaxLength(300, { each: true })
  lines?: string[];
}

export class BudRateDto {
  @IsInt()
  @Min(1)
  @Max(4)
  rating!: number;
}

export class BudSessionDto {
  @IsIn(['REVIEW', 'FLASHCARDS', 'QUIZ', 'TEACH_BACK', 'CHAT'])
  type!: 'REVIEW' | 'FLASHCARDS' | 'QUIZ' | 'TEACH_BACK' | 'CHAT';

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  @MaxLength(200, { each: true })
  stableKeys?: string[];
}
