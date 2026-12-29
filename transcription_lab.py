"""Local-only side-by-side Whisper benchmark."""

import logging
import re
import unicodedata
from pathlib import Path
from time import perf_counter
from typing import Annotated

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles

from app import (
    AUDIO_EXTENSIONS, MAX_AUDIO_BYTES, ROOT, Language,
    UnreadableTranscript, decode_transcript, event, load_whisper_model, whisper_model_lock,
)

MODELS = ('small', 'turbo')
logger = logging.getLogger(__name__)
app = FastAPI(title='Voice-to-Insight transcription test')
app.mount('/static', StaticFiles(directory=ROOT / 'static'), name='static')


@app.get('/', include_in_schema=False)
async def index():
    return FileResponse(ROOT / 'static' / 'transcription-lab.html')


def words(text):
    normalized = unicodedata.normalize('NFKC', text).casefold()
    normalized = ''.join(
        char for char in normalized
        if not (unicodedata.category(char).startswith('M') and char >= '\u0600' and char <= '\u06ff')
        and char != '\u0640'
    )
    return re.findall(r'[^\W_]+(?:[’\'][^\W_]+)*', normalized)


def word_errors(reference, transcript):
    expected = words(reference)
    if not expected:
        return None
    actual = words(transcript)
    distance = list(range(len(expected) + 1))
    for row, word in enumerate(actual, start=1):
        previous, distance = distance, [row]
        for column, wanted in enumerate(expected, start=1):
            distance.append(min(previous[column] + 1, distance[column - 1] + 1,
                                previous[column - 1] + (wanted != word)))
    return {'edits': distance[-1], 'reference_words': len(expected)}


def compare_model(name, audio, speech_language, reference):
    with whisper_model_lock:
        start = perf_counter()
        model = load_whisper_model(name)
        load_seconds = perf_counter() - start
    start = perf_counter()
    transcript = decode_transcript(model, audio, speech_language)
    decode_seconds = perf_counter() - start
    if not transcript:
        raise UnreadableTranscript('No speech was transcribed. Try a clearer recording.')
    return {
        'transcript': transcript,
        'load_seconds': round(load_seconds, 2),
        'decode_seconds': round(decode_seconds, 2),
        'word_errors': word_errors(reference, transcript),
    }


@app.post('/api/compare', response_class=StreamingResponse)
async def compare(
    audio: Annotated[UploadFile, File()],
    speech_language: Annotated[Language, Form()],
    reference: Annotated[str, Form(max_length=2000)] = '',
):
    if Path(audio.filename or '').suffix.lower() not in AUDIO_EXTENSIONS:
        raise HTTPException(415, 'Select a supported audio file, such as WAV, MP3, M4A, or WebM.')
    data = await audio.read(MAX_AUDIO_BYTES + 1)
    if not data:
        raise HTTPException(400, 'This audio file is empty.')
    if len(data) > MAX_AUDIO_BYTES:
        raise HTTPException(413, 'Select an audio file under 25 MB.')

    async def results():
        for model in MODELS:
            yield event(model, 'running')
            try:
                result = await run_in_threadpool(compare_model, model, data, speech_language, reference)
            except UnreadableTranscript as error:
                yield event(model, 'error', message=str(error))
            except Exception as error:
                logger.warning('Model %s comparison failed (%s)', model, type(error).__name__)
                yield event(model, 'error', message='This model could not load or transcribe the clip. Check the server log.')
            else:
                yield event(model, 'done', **result)

    return StreamingResponse(results(), media_type='application/x-ndjson', headers={'Cache-Control': 'no-store'})
