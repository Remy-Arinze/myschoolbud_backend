import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString } from 'class-validator';

// ============================================
// Curriculum Item DTO (Enhanced with progress tracking)
// ============================================

export class CurriculumItemDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  curriculumId: string;

  @ApiProperty({ example: 1, description: 'Week number (1-13)' })
  weekNumber: number;

  @ApiProperty({ description: 'Main topic' })
  topic: string;

  @ApiProperty({ type: [String], description: 'Sub-topics' })
  subTopics: string[];

  @ApiProperty({ type: [String], description: 'Learning objectives' })
  objectives: string[];

  @ApiProperty({ type: [String], description: 'Suggested activities' })
  activities: string[];

  @ApiProperty({ type: [String], description: 'Required resources' })
  resources: string[];

  @ApiPropertyOptional({ description: 'Assessment method' })
  assessment: string | null;

  @ApiProperty({ description: 'Display order' })
  order: number;

  // Customization tracking
  @ApiProperty({ description: 'Whether modified from Agora template' })
  isCustomized: boolean;

  @ApiPropertyOptional({ description: 'Original Agora topic (if customized)' })
  originalTopic: string | null;

  // Progress tracking
  @ApiProperty({
    enum: ['PENDING', 'IN_PROGRESS', 'COMPLETED', 'SKIPPED'],
    description: 'Week status',
  })
  status: string;

  @ApiPropertyOptional({ description: 'When this week was taught' })
  taughtAt: Date | null;

  @ApiPropertyOptional({ description: "Teacher's notes after teaching" })
  teacherNotes: string | null;

  @ApiPropertyOptional({ description: 'Teacher ID who marked complete' })
  completedBy: string | null;

  @ApiProperty()
  createdAt: Date;

  @ApiProperty()
  updatedAt: Date;

  @ApiPropertyOptional()
  calendarStartDate?: Date | null;

  @ApiPropertyOptional()
  calendarEndDate?: Date | null;

  @ApiPropertyOptional({ description: 'Extra calendar week beyond the library plan' })
  isCatchUp?: boolean;

  @ApiPropertyOptional({ description: 'Plan week with no instructional date this term' })
  outsideCalendar?: boolean;
}

// ============================================
// Curriculum DTO (Enhanced with status & NERDC)
// ============================================

export class CurriculumDto {
  @ApiProperty()
  id: string;

  @ApiPropertyOptional({ description: 'School ID' })
  schoolId: string | null;

  @ApiPropertyOptional({ description: 'Class ID (for TERTIARY)' })
  classId: string | null;

  @ApiPropertyOptional({ description: 'Class Level ID (for PRIMARY/SECONDARY)' })
  classLevelId: string | null;

  @ApiPropertyOptional({ description: 'Subject ID' })
  subjectId: string | null;

  @ApiPropertyOptional({ description: 'Subject name (legacy)' })
  subject: string | null;

  @ApiProperty()
  teacherId: string;

  @ApiPropertyOptional({ description: 'Teacher name' })
  teacherName?: string;

  @ApiProperty()
  academicYear: string;

  @ApiPropertyOptional()
  termId: string | null;

  @ApiPropertyOptional({ description: 'Term name' })
  termName?: string;

  // Agora Template Integration
  @ApiPropertyOptional({ description: 'Agora curriculum template ID' })
  agoraCurriculumTemplateId: string | null;

  @ApiProperty({ description: 'Whether generated from Agora template' })
  isAgoraBased: boolean;

  @ApiProperty({ description: 'Number of customizations made' })
  customizations: number;

  // Status & Approval
  @ApiProperty({
    enum: ['DRAFT', 'SUBMITTED', 'APPROVED', 'ACTIVE', 'COMPLETED', 'REJECTED'],
    description: 'Curriculum status',
  })
  status: string;

  @ApiPropertyOptional({ description: 'When submitted for approval' })
  submittedAt: Date | null;

  @ApiPropertyOptional({ description: 'Admin who approved' })
  approvedBy: string | null;

  @ApiPropertyOptional({ description: 'When approved' })
  approvedAt: Date | null;

  @ApiPropertyOptional({ description: 'Reason for rejection' })
  rejectionReason: string | null;

  @ApiProperty()
  isActive: boolean;

  @ApiProperty()
  createdAt: Date;

  @ApiProperty()
  updatedAt: Date;

  @ApiProperty({ type: [CurriculumItemDto] })
  items: CurriculumItemDto[];

  // Computed progress stats
  @ApiPropertyOptional({ description: 'Total plan weeks (excludes catch-up rows)' })
  totalWeeks?: number;

  @ApiPropertyOptional({ description: 'Completed plan weeks' })
  completedWeeks?: number;

  @ApiPropertyOptional({ description: 'Progress percentage' })
  progressPercentage?: number;

  @ApiPropertyOptional({ description: 'How this scheme sits on the term calendar' })
  calendarCoverage?: {
    instructionalWeeks: number;
    planWeeks: number;
    unscheduledWeeks: number;
    bufferWeeks: number;
    mismatch: 'ALIGNED' | 'SHORT' | 'LONG';
  };

  @ApiPropertyOptional({ description: 'Whether school admins can add, remove, or reorder weeks' })
  structureEditable?: boolean;

  @ApiPropertyOptional({ description: 'Why structure edits are locked, if not editable' })
  structureLockReason?: string | null;

  @ApiPropertyOptional({ description: 'A new version waiting to replace this published scheme' })
  pendingVersionId?: string | null;

  @ApiPropertyOptional({ description: 'Set when this is a new version waiting to replace the live scheme' })
  replacesSchemeId?: string | null;
}

// ============================================
// Curriculum Summary DTO (for listing)
// ============================================

export class CurriculumSummaryDto {
  @ApiProperty()
  subjectId: string;

  @ApiProperty()
  subjectName: string;

  @ApiPropertyOptional()
  subjectCode: string | null;

  @ApiProperty({ description: 'Whether subject is required in timetable' })
  isRequired: boolean;

  @ApiPropertyOptional({ example: 'clx1234567890', description: 'Agora curriculum template ID to base on' })
  @IsString()
  @IsOptional()
  agoraCurriculumTemplateId?: string;

  @ApiPropertyOptional({ description: 'Existing curriculum ID if any' })
  curriculumId: string | null;

  @ApiPropertyOptional({
    enum: ['DRAFT', 'SUBMITTED', 'APPROVED', 'ACTIVE', 'COMPLETED', 'REJECTED'],
    description: 'Curriculum status if exists',
  })
  status: string | null;

  @ApiPropertyOptional()
  teacherId: string | null;

  @ApiPropertyOptional()
  teacherName: string | null;

  @ApiProperty({ description: 'Total weeks defined' })
  weeksTotal: number;

  @ApiProperty({ description: 'Weeks marked as completed' })
  weeksCompleted: number;

  @ApiProperty({ description: 'Whether based on Agora template' })
  isAgoraBased: boolean;

  @ApiProperty({ description: 'Periods per week from timetable' })
  periodsPerWeek: number;

  // Teachers from timetable (for multi-teacher support)
  @ApiPropertyOptional({ type: [Object], description: 'Teachers assigned in timetable' })
  teachers?: { id: string; name: string }[];
}

// ============================================
// Subject from Timetable DTO
// ============================================

export class TimetableSubjectDto {
  @ApiProperty()
  subjectId: string;

  @ApiProperty()
  subjectName: string;

  @ApiPropertyOptional()
  subjectCode: string | null;

  @ApiProperty({ description: 'Number of periods per week' })
  periodsPerWeek: number;

  @ApiProperty({ type: [Object], description: 'Teachers assigned to this subject' })
  teachers: { id: string; name: string }[];
}
