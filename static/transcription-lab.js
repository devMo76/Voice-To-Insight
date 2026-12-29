const byId = (id) => document.getElementById(id);
const form = byId('compare-form');
const fileInput = byId('audio-file');
const recordButton = byId('record-test');
const compareButton = byId('compare');
const language = byId('test-language');
const preview = byId('test-preview');
const error = byId('test-error');
let clip, previewUrl, recorder;
let busy = false;
let openingMic = false;

function setError(message = '') {
  error.textContent = message;
  error.hidden = !message;
}

function syncControls() {
  fileInput.disabled = busy || openingMic || Boolean(recorder);
  recordButton.disabled = busy || openingMic;
  compareButton.disabled = !clip || !language.value || busy || openingMic || Boolean(recorder);
}

language.addEventListener('change', syncControls);

function setClip(file) {
  preview.pause();
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  clip = file;
  previewUrl = file ? URL.createObjectURL(file) : null;
  if (previewUrl) preview.src = previewUrl;
  else preview.removeAttribute('src');
  preview.hidden = !file;
  syncControls();
}

fileInput.addEventListener('change', () => {
  setError();
  setClip(fileInput.files[0]);
});

recordButton.addEventListener('click', async () => {
  if (recorder) {
    if (recorder.state === 'recording') recorder.stop();
    return;
  }
  openingMic = true;
  syncControls();
  setError();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const mimeType = ['audio/webm', 'audio/mp4', 'audio/ogg'].find(type => MediaRecorder.isTypeSupported(type));
    recorder = new MediaRecorder(stream, mimeType ? { mimeType } : {});
    const chunks = [];
    let failed = false;
    const timer = setTimeout(() => {
      if (recorder?.state === 'recording') recorder.stop();
    }, 5 * 60_000);
    recorder.addEventListener('dataavailable', ({ data }) => {
      if (data.size) chunks.push(data);
    });
    recorder.addEventListener('error', () => {
      failed = true;
      setError('Recording failed. Try again or upload an audio clip.');
      if (recorder?.state === 'recording') recorder.stop();
    });
    recorder.addEventListener('stop', () => {
      clearTimeout(timer);
      const type = chunks[0]?.type || recorder.mimeType;
      const extension = { 'audio/webm': 'webm', 'audio/mp4': 'mp4', 'audio/ogg': 'ogg' }[type.split(';')[0]];
      stream.getTracks().forEach(track => track.stop());
      recorder = null;
      recordButton.textContent = 'Record a clip';
      if (!failed && chunks.length && extension) {
        fileInput.value = '';
        setClip(new File(chunks, 'recording.' + extension, { type }));
      } else if (!failed) {
        setError('No usable recording. Try again or upload an audio clip.');
      }
      syncControls();
    }, { once: true });
    recorder.start();
    recordButton.textContent = 'Stop recording';
  } catch {
    stream?.getTracks().forEach(track => track.stop());
    recorder = null;
    setError('Could not start the microphone. Check permission or upload an audio clip.');
  } finally {
    openingMic = false;
    syncControls();
  }
});

function showResult(update) {
  const card = byId(update.stage);
  const status = card.querySelector('.lab-status');
  const transcript = card.querySelector('.payload');
  if (update.status === 'running') {
    status.textContent = 'Loading model and transcribing…';
  } else if (update.status === 'error') {
    status.textContent = update.message;
  } else {
    const score = update.word_errors;
    const accuracy = score ? ' · ' + score.edits + ' word edits for ' + score.reference_words + ' reference words' : '';
    status.textContent = 'Load ' + update.load_seconds + ' s · Transcribe ' + update.decode_seconds + ' s' + accuracy;
    transcript.textContent = update.transcript;
    transcript.hidden = false;
  }
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (compareButton.disabled) return;
  setError();
  busy = true;
  syncControls();
  const body = new FormData(form);
  body.set('audio', clip);
  for (const id of ['small', 'turbo']) {
    byId(id).querySelector('.lab-status').textContent = 'Queued';
    byId(id).querySelector('.payload').hidden = true;
  }
  const finished = new Set();
  try {
    const response = await fetch('/api/compare', { method: 'POST', body });
    if (!response.ok) {
      const detail = (await response.json()).detail;
      throw new Error(typeof detail === 'string' ? detail : 'Could not compare these models.');
    }
    let pending = '';
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      pending += chunk;
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) {
        if (!line) continue;
        const update = JSON.parse(line);
        showResult(update);
        if (update.status !== 'running') finished.add(update.stage);
      }
    }
    if (finished.size !== 2) throw new Error('The comparison stopped before both models finished.');
  } catch (failure) {
    setError(failure.message);
  } finally {
    busy = false;
    syncControls();
  }
});
