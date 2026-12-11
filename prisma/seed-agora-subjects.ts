/// <reference types="node" />
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

/**
 * National subject library, built on the NERDC 2025 curriculum (Basic & Senior Secondary).
 * It is only a starting point: each school copies what it wants, renames, drops or adds
 * its own subjects, and sets its own periods. Nothing reads `offerings` once a school has its own plan.
 *
 * offerings: where the 2025 template places a subject, with suggested periods a week.
 *   kind COMPULSORY = everyone in the stream; ELECTIVE = chosen (SS: 3-4 across any field);
 *   TRADE = one of six per student; FAITH = CRS or Islamic Studies; LANGUAGE = one Nigerian language;
 *   OPTIONAL = offered if the school teaches it. Period counts are our defaults (NERDC publishes none).
 * Primary placements are unchanged from the previous library.
 */
type Stream = 'PRIMARY' | 'JUNIOR' | 'SENIOR';
type Kind = 'COMPULSORY' | 'ELECTIVE' | 'TRADE' | 'FAITH' | 'LANGUAGE' | 'OPTIONAL';
type Offering = { stream: Stream; kind: Kind; periods: number };
const o = (stream: Stream, kind: Kind, periods: number): Offering => ({ stream, kind, periods });
const P = (k: Kind, n: number) => o('PRIMARY', k, n);
const J = (k: Kind, n: number) => o('JUNIOR', k, n);
const S = (k: Kind, n: number) => o('SENIOR', k, n);

type LibrarySubject = {
  code: string;
  name: string;
  field: 'CORE' | 'SCIENCE' | 'HUMANITIES' | 'BUSINESS' | 'TRADE' | 'LANGUAGE' | 'FAITH' | 'ARTS';
  offerings: Offering[];
  edition?: 'CURRENT' | 'LEGACY';
  replacedByCode?: string;
};

const TRADE = (code: string, name: string): LibrarySubject =>
  ({ code, name, field: 'TRADE', offerings: [J('TRADE', 2), S('TRADE', 3)] });

const AGORA_SUBJECTS: LibrarySubject[] = [
  // Core
  { code: 'ENG', name: 'English Language', field: 'CORE', offerings: [P('COMPULSORY', 5), J('COMPULSORY', 5), S('COMPULSORY', 5)] },
  { code: 'MTH', name: 'Mathematics', field: 'CORE', offerings: [P('COMPULSORY', 5), J('COMPULSORY', 5), S('COMPULSORY', 5)] },
  { code: 'CSC', name: 'Digital Technologies', field: 'CORE', offerings: [J('COMPULSORY', 2), S('COMPULSORY', 3)] },
  { code: 'CHS', name: 'Citizenship and Heritage Studies', field: 'CORE', offerings: [S('COMPULSORY', 2)] },
  { code: 'SCS', name: 'Social and Citizenship Studies', field: 'CORE', offerings: [J('COMPULSORY', 2)] },
  { code: 'INS', name: 'Intermediate Science', field: 'SCIENCE', offerings: [J('COMPULSORY', 4)] },
  { code: 'PHE', name: 'Physical & Health Education', field: 'CORE', offerings: [P('COMPULSORY', 2), J('COMPULSORY', 2)] },
  { code: 'BUS', name: 'Business Studies', field: 'BUSINESS', offerings: [J('COMPULSORY', 2)] },
  { code: 'CCA', name: 'Cultural & Creative Arts', field: 'ARTS', offerings: [P('COMPULSORY', 2), J('COMPULSORY', 2)] },
  { code: 'HIS', name: 'Nigerian History', field: 'HUMANITIES', offerings: [J('COMPULSORY', 2), S('ELECTIVE', 3)] },

  // Primary (unchanged)
  { code: 'BSC', name: 'Basic Science', field: 'SCIENCE', offerings: [P('COMPULSORY', 3)], replacedByCode: 'INS' },
  { code: 'SST', name: 'Social Studies', field: 'HUMANITIES', offerings: [P('COMPULSORY', 2)], replacedByCode: 'SCS' },
  { code: 'CIV', name: 'Civic Education', field: 'HUMANITIES', offerings: [P('COMPULSORY', 1)], replacedByCode: 'SCS' },
  { code: 'RKS', name: 'Religious Knowledge Studies', field: 'FAITH', offerings: [P('COMPULSORY', 2)] },

  // Languages and faith
  { code: 'NLG', name: 'Nigerian Language', field: 'LANGUAGE', offerings: [P('COMPULSORY', 2), J('LANGUAGE', 2), S('ELECTIVE', 3)] },
  { code: 'FRN', name: 'French', field: 'LANGUAGE', offerings: [J('OPTIONAL', 2), S('ELECTIVE', 3)] },
  { code: 'ARB', name: 'Arabic', field: 'LANGUAGE', offerings: [J('OPTIONAL', 2), S('ELECTIVE', 3)] },
  { code: 'CRS', name: 'Christian Religious Studies', field: 'FAITH', offerings: [J('FAITH', 2), S('ELECTIVE', 3)] },
  { code: 'IRS', name: 'Islamic Studies', field: 'FAITH', offerings: [J('FAITH', 2), S('ELECTIVE', 3)] },

  // SS electives: science
  { code: 'BIO', name: 'Biology', field: 'SCIENCE', offerings: [S('ELECTIVE', 4)] },
  { code: 'CHM', name: 'Chemistry', field: 'SCIENCE', offerings: [S('ELECTIVE', 4)] },
  { code: 'PHY', name: 'Physics', field: 'SCIENCE', offerings: [S('ELECTIVE', 4)] },
  { code: 'AGR', name: 'Agriculture', field: 'SCIENCE', offerings: [S('ELECTIVE', 3)] },
  { code: 'FMT', name: 'Further Mathematics', field: 'SCIENCE', offerings: [S('ELECTIVE', 4)] },
  { code: 'PED', name: 'Physical Education', field: 'SCIENCE', offerings: [S('ELECTIVE', 3)] },
  { code: 'HED', name: 'Health Education', field: 'SCIENCE', offerings: [S('ELECTIVE', 3)] },
  { code: 'FNT', name: 'Foods & Nutrition', field: 'SCIENCE', offerings: [S('ELECTIVE', 3)] },
  { code: 'GEO', name: 'Geography', field: 'SCIENCE', offerings: [S('ELECTIVE', 3)] },
  { code: 'TDR', name: 'Technical Drawing', field: 'SCIENCE', offerings: [S('ELECTIVE', 3)] },

  // SS electives: humanities
  { code: 'GOV', name: 'Government', field: 'HUMANITIES', offerings: [S('ELECTIVE', 3)] },
  { code: 'LIT', name: 'Literature in English', field: 'HUMANITIES', offerings: [S('ELECTIVE', 3)] },
  { code: 'FNA', name: 'Visual Arts', field: 'ARTS', offerings: [S('ELECTIVE', 3)] },
  { code: 'MUS', name: 'Music', field: 'ARTS', offerings: [S('ELECTIVE', 3)] },
  { code: 'HOM', name: 'Home Management', field: 'HUMANITIES', offerings: [S('ELECTIVE', 3)] },
  { code: 'CTC', name: 'Catering Craft', field: 'HUMANITIES', offerings: [S('ELECTIVE', 3)] },

  // SS electives: business
  { code: 'ACC', name: 'Accounting', field: 'BUSINESS', offerings: [S('ELECTIVE', 3)] },
  { code: 'COM', name: 'Commerce', field: 'BUSINESS', offerings: [S('ELECTIVE', 3)] },
  { code: 'MKT', name: 'Marketing', field: 'BUSINESS', offerings: [S('ELECTIVE', 3)] },
  { code: 'ECO', name: 'Economics', field: 'BUSINESS', offerings: [S('ELECTIVE', 3)] },

  // Trade subjects (one per student, JSS and SS)
  TRADE('TSP', 'Solar PV Installation and Maintenance'),
  TRADE('TFD', 'Fashion Design and Garment Making'),
  TRADE('TLV', 'Livestock Farming'),
  TRADE('TBC', 'Beauty and Cosmetology'),
  TRADE('TCH', 'Computer Hardware and GSM Repairs'),
  TRADE('THC', 'Horticulture and Crop Production'),

  // Older curriculum: kept so schools still teaching it lose nothing; not offered to new schools.
  { code: 'BTC', name: 'Basic Technology', field: 'SCIENCE', offerings: [], edition: 'LEGACY', replacedByCode: 'INS' },
];

async function seedAgoraSubjects() {
  console.log('🌱 Seeding Agora Subjects...\n');

  const subjectModel = (prisma as any).agoraSubject || (prisma as any).nerdcSubject;

  if (!subjectModel) {
    throw new Error('❌ Could not find agoraSubject or nerdcSubject model on Prisma client');
  }

  console.log('📚 Upserting the 2025 national library...');
  for (const subject of AGORA_SUBJECTS) {
    const streams = [...new Set(subject.offerings.map((x) => x.stream))];
    const schoolTypes = [
      ...(streams.includes('PRIMARY') ? ['PRIMARY'] : []),
      ...(streams.some((x) => x !== 'PRIMARY') || subject.edition === 'LEGACY' ? ['SECONDARY'] : []),
    ];
    const compulsorySomewhere = subject.offerings.some((x) => x.kind === 'COMPULSORY');
    const data = {
      name: subject.name,
      category: compulsorySomewhere ? 'CORE' : 'ELECTIVE',
      schoolTypes,
      levelStreams: subject.edition === 'LEGACY' ? ['JUNIOR'] : streams,
      field: subject.field,
      edition: subject.edition ?? 'CURRENT',
      replacedByCode: subject.replacedByCode ?? null,
      offerings: subject.offerings,
    };
    await subjectModel.upsert({ where: { code: subject.code }, create: { code: subject.code, ...data }, update: data });
    console.log(`  ✓ ${subject.code}: ${subject.name} [${data.levelStreams.join(', ')}]${data.edition === 'LEGACY' ? ' (legacy)' : ''}`);
  }

  console.log('\n✅ Agora Subjects seeding complete!');
}

seedAgoraSubjects()
  .catch((e) => {
    console.error('Error seeding subjects:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });

export { seedAgoraSubjects };
