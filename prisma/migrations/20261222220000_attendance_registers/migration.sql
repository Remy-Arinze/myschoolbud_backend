-- Registers: an admin can take or fix a register too, so the teacher is optional and the
-- person who saved the mark is kept. A teacher leaving no longer deletes the school's history.
ALTER TABLE "Attendance" ALTER COLUMN "teacherId" DROP NOT NULL;
ALTER TABLE "Attendance" ADD COLUMN "markedById" TEXT;
ALTER TABLE "Attendance" DROP CONSTRAINT IF EXISTS "Attendance_teacherId_fkey";
ALTER TABLE "Attendance" ADD CONSTRAINT "Attendance_teacherId_fkey"
  FOREIGN KEY ("teacherId") REFERENCES "Teacher"("id") ON DELETE SET NULL ON UPDATE CASCADE;
