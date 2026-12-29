# Voice-to-Insight

**Turn an English or Arabic note into a task, a social caption, or a summary.**

Record in your browser or type a note, then choose English or Arabic for that note. The app shows the transcript, classifies your intent, and delivers the result in the selected language. Tasks can go straight to your Notion calendar, with a review step when the title or schedule needs clarification.

## See it in action

![Voice-to-Insight dashboard with recording controls, a language selector, and saved English and Arabic tasks](docs/media/voice-to-insight.png)

<details>
<summary>Review a task before saving</summary>

When a note gives two possible dates, Voice-to-Insight asks you to confirm the schedule.

![Voice-to-Insight showing an English transcript and an editable task draft with conflicting dates](docs/media/task-review.png)
</details>

<details>
<summary>Open a saved task in Notion</summary>

The saved task opens in the connected Notion database with its title and scheduled time.

![The Go to camp task in Notion with its scheduled date and time](docs/media/notion-task.png)
</details>

## What you can do

| Say or type | Get back |
| --- | --- |
| «ذكّرني أن أرسل العرض للعميل يوم الخميس.» | A clean task title and a due date. If Notion is configured, clear tasks sync automatically. Ambiguous tasks wait for confirmation. |
| “Write a LinkedIn caption about a lesson I learned from launching our first product.” | A caption for Instagram or LinkedIn. Choose the platform or leave it on Auto-detect. |
| «لخّص اجتماعنا. انتقل موعد الإطلاق إلى يوم الاثنين، وسيجهز فريق التصميم النسخة النهائية.» | A short overview and key points in the selected language. |

The interface supports right-to-left text, recording playback, and a microphone-reactive waveform. The saved-task list lasts for the current server session. Entries already written to Notion remain in Notion.

## Run locally

Use Python 3.11 or newer. Clone the repository and open it in PowerShell.

```powershell
git clone https://github.com/devMo76/Voice-To-Insight.git
Set-Location Voice-To-Insight
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
Copy-Item .env.example .env
```

Set `ANTHROPIC_API_KEY` in `.env`, then start the server.

```powershell
.\.venv\Scripts\python.exe -m uvicorn app:app --port 8001
```

Open [Voice-to-Insight on localhost](http://127.0.0.1:8001/). On macOS or Linux, use `.venv/bin/python` and copy the configuration with `cp .env.example .env`.

Recording requires localhost or HTTPS. Recordings are limited to five minutes and 25 MB. Typed notes accept up to 12,000 characters. Use one server worker so requests share the same in-memory task list.

## Compare transcription models

Run the local test page separately from the main app.

```powershell
.\.venv\Scripts\python.exe -m uvicorn transcription_lab:app --host 127.0.0.1 --port 8002
```

Open [the transcription test](http://127.0.0.1:8002/), record or upload a clip, and select its language. Whisper Small and Turbo process the same audio and show their transcripts, model load times, and transcription times. Enter the words you said to see how many word edits each result needs. Formatting differences such as “four” versus “4” can count as edits. The first Turbo run downloads the model if it isn’t cached. The test runs locally and makes no requests to Claude or Notion.

## Connect a Notion calendar

1. Open a Notion database with a calendar view. From the menu beside **New**, create a database template named **Voice-to-Insight Task**. Leave its date blank. [Notion database templates](https://www.notion.com/help/database-templates)
2. In `.env`, set `NOTION_DATABASE_LINK` to your database link. If you used another template name, set `NOTION_TEMPLATE_NAME`. Set `NOTION_TEMPLATE_LINK` to the template URL if the connection check cannot locate it by name. The default properties are **Name** and **Date**, and the default timezone is `Asia/Kuala_Lumpur`. Adjust them with `NOTION_TITLE_PROPERTY`, `NOTION_DATE_PROPERTY`, and `NOTION_TIMEZONE`.
3. Run the connection check and approve access with an account that can edit the database. Restart the server after changing `.env`. [Notion MCP authorization](https://developers.notion.com/guides/mcp/get-started-with-mcp)

```powershell
.\.venv\Scripts\python.exe notion_mcp.py
```

A Business or Enterprise workspace owner can alternatively configure `NOTION_MCP_TOKEN`. The connection check reads the target without creating a task.

## How it works

![Animated workflow showing Capture, Transcribe, Classify, and Deliver](docs/media/workflow.gif)

- **Faster Whisper** transcribes audio locally. The multilingual `small` model is downloaded into `.model-cache/` the first time it is needed. [Faster Whisper](https://github.com/SYSTRAN/faster-whisper)
- **Claude** receives the typed note or the local transcript and returns structured classification and results. Change the default `claude-haiku-5-5` with `ANTHROPIC_MODEL`. [Claude Structured Outputs](https://platform.claude.com/docs/en/build-with-claude/structured-outputs)
- **FastAPI and vanilla JavaScript** stream each processing stage to the browser. **Notion MCP** creates the calendar entry for approved or unambiguous tasks.
