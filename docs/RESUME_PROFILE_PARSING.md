# Student profile resume parsing

Resume parsing is part of the existing student profile. The uploaded PDF or DOCX is
stored through the private asset-storage backend. Parsing creates a private preview;
the profile is not changed until the student reviews the fields, chooses an action
for every populated field, and confirms.

## Database migration

From `backend`:

```powershell
python -m alembic upgrade head
```

The migration `0059_resume_profile_parser` adds nullable JSON columns
`resumes.parse_preview` and `student_profiles.resume_details`.

To reverse only this migration, from `backend`:

```powershell
python -m alembic downgrade 0058_interview_ai_interviewer
```

Downgrade drops those two columns and therefore permanently removes unconfirmed
previews and saved parsed details. Back up the database before downgrading.

## Run and test

From the repository root:

```powershell
cd backend
$env:MIN_TEST_COUNT = "0"
python -m pytest ..\tests\test_resume_profile_parser.py -q --no-header
cd ..\frontend
npm test -- src/components/profile/ResumeParserPanel.test.tsx
$env:VITE_API_URL = "http://localhost:8010"
npm run build
```

Start the backend and frontend using the normal development commands. On the student
profile page:

1. Accept the private-storage and AI-extraction notice.
2. Upload a PDF or DOCX no larger than 5 MB.
3. Choose **Parse resume for review**. A scanned PDF without a text layer is rejected;
   OCR is not used.
4. Edit the extracted fields and choose **Use resume value**, **Keep current profile
   value**, or (for skills) **Merge skills** for each populated field.
5. Confirm to apply the selected values, or discard the preview without changing the
   profile. **Delete parsed data** clears the saved extraction; deleting the resume
   also clears its saved extraction.

The parser uses the existing configured LLM provider settings and API keys. No new
environment variables or provider dependencies are introduced. `python-docx` is
added for DOCX text extraction.

## Sample resume content

Create a PDF with selectable text or a DOCX containing the following fictional data:

```text
Jordan Example
Email: jordan@example.test
Phone: +1 555 010 2040
Headline: Junior backend developer

Summary: Computer science student interested in reliable web services.
Skills: Python, FastAPI, PostgreSQL

Education
Example State University — BSc Computer Science — 2022 to 2026

Experience
Example Labs — Software Intern — May 2025 to August 2025
Built a small internal issue-tracking API.

Projects
Study Planner — Python, FastAPI — https://example.test/study-planner

Certifications
Cloud Fundamentals — Example Learning — 2025

Links
GitHub: https://github.com/jordan-example
LinkedIn: https://www.linkedin.com/in/jordan-example
Portfolio: https://jordan.example.test
```
