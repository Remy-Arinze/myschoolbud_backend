import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsString, IsNotEmpty, IsNumber, IsOptional, IsArray, IsEnum, MaxLength, Max, Min, ArrayMaxSize } from 'class-validator';

// Caps keep one request from running up a huge AI bill or flooding the model.

export class GenerateQuizDto {
    @ApiProperty({ example: 'Algebraic Expressions' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(200)
    topic: string;

    @ApiProperty({ example: 'Mathematics' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(100)
    subject: string;

    @ApiProperty({ example: 'JSS 2' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(50)
    gradeLevel: string;

    @ApiProperty({ example: 10, required: false })
    @IsNumber()
    @IsOptional()
    @Min(1)
    @Max(50)
    questionCount?: number;

    @ApiProperty({ example: ['multiple_choice'], required: false })
    @IsArray()
    @IsString({ each: true })
    @IsOptional()
    @ArrayMaxSize(5)
    questionTypes?: ('multiple_choice' | 'true_false' | 'short_answer')[];

    @ApiProperty({ example: 'medium', required: false })
    @IsEnum(['easy', 'medium', 'hard'])
    @IsOptional()
    difficulty?: 'easy' | 'medium' | 'hard';
}

export class GenerateAssessmentDto {
    @ApiProperty({ example: 'Algebraic Expressions' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(200)
    topic: string;

    @ApiProperty({ example: 'Mathematics' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(100)
    subject: string;

    @ApiProperty({ example: 'JSS 2' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(50)
    gradeLevel: string;

    @ApiProperty({ example: 20, required: false })
    @IsNumber()
    @IsOptional()
    @Min(1)
    @Max(50)
    questionCount?: number;

    @ApiProperty({ example: ['multiple_choice', 'short_answer', 'essay'], required: false })
    @IsArray()
    @IsString({ each: true })
    @IsOptional()
    @ArrayMaxSize(5)
    questionTypes?: ('multiple_choice' | 'short_answer' | 'essay')[];

    @ApiProperty({ example: 'mixed', required: false })
    @IsEnum(['easy', 'medium', 'hard', 'mixed'])
    @IsOptional()
    difficulty?: 'easy' | 'medium' | 'hard' | 'mixed';

    @ApiProperty({ example: 'NERDC', required: false })
    @IsString()
    @IsOptional()
    @MaxLength(4000)
    curriculum?: string;

    @ApiPropertyOptional()
    @IsOptional()
    @IsString()
    @MaxLength(40)
    schemeOfWorkId?: string;

    @ApiPropertyOptional()
    @IsOptional()
    @IsArray()
    @ArrayMaxSize(20)
    weekIds?: string[];

    @ApiPropertyOptional()
    @IsOptional()
    @IsString()
    @MaxLength(40)
    gradeType?: string;

    @ApiPropertyOptional()
    @IsOptional()
    @IsArray()
    @ArrayMaxSize(20)
    weeks?: Array<{
        weekNumber: number;
        topic: string;
        stableKey?: string;
        subTopics?: string[];
        learningOutcomes?: string[];
        assessmentType?: string;
    }>;
}

export class GradeEssayDto {
    @ApiProperty({ example: 'Discuss the impact of climate change.' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(2000)
    prompt: string;

    @ApiProperty({ example: 'Climate change is bad because...' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(20000)
    essay: string;

    @ApiProperty({ example: 'Score on grammar, relevance, and strength of argument', required: false })
    @IsString()
    @IsOptional()
    @MaxLength(4000)
    rubric?: string;

    @ApiProperty({ example: 100, required: false })
    @IsNumber()
    @IsOptional()
    @Min(1)
    @Max(1000)
    maxScore?: number;

    @ApiProperty({ example: 'English' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(100)
    subject: string;

    @ApiProperty({ example: 'SS 2' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(50)
    gradeLevel: string;
}

export class GenerateLessonPlanDto {
    @ApiProperty({ example: 'Photosynthesis' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(200)
    topic: string;

    @ApiProperty({ example: 'Biology' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(100)
    subject: string;

    @ApiProperty({ example: 'SS 1' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(50)
    gradeLevel: string;

    @ApiProperty({ example: ['Understand the light phase', 'Explain the dark phase'] })
    @IsArray()
    @IsString({ each: true })
    @IsNotEmpty()
    @ArrayMaxSize(10)
    objectives: string[];

    @ApiProperty({ example: 40, required: false })
    @IsNumber()
    @IsOptional()
    @Min(5)
    @Max(240)
    duration?: number;
}
