const byId = (id) => document.getElementById(id);
const form = byId('note-form');
const note = byId('note');
const record = byId('record');
const preview = byId('preview');
const previewPlayer = byId('preview-player');
const previewPlay = byId('preview-play');
const previewSeek = byId('preview-seek');
const previewVolume = byId('preview-volume');
const noteLanguage = byId('speech-language');
const steps = [...byId('steps').children];
const modes = ['voice', 'text'];
const audioLimit = 25_000_000;
const timeLimit = 5 * 60_000;
const wave = byId('wave');
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const idleHeights = [4, 8, 6, 14, 10, 22, 16, 34, 22, 44, 28, 52, 36, 22, 48, 58, 32, 44, 24, 38, 30, 16, 26, 18, 10, 14, 8, 6, 4];
const waveBars = idleHeights.map((height) => {
  const bar = document.createElement('i');
  bar.style.setProperty('--height', height + 'px');
  wave.append(bar);
  return bar;
});

let mode = 'voice';
let recorder = null;
let recording = null;
let previewUrl = null;
let previewLength = 0;
let capturing = false;
let startingMic = false;
let processing = false;
let reviewPending = false;

const actionTitles = {
  en: { task: 'Task saved', summary: 'Key points', instagram: 'Instagram caption', linkedin: 'LinkedIn caption' },
  ar: { task: 'تم حفظ المهمة', summary: 'النقاط الرئيسية', instagram: 'منشور إنستغرام', linkedin: 'منشور لينكدإن' },
};
const statusLabels = { running: 'In progress', done: 'Done', skipped: 'Skipped', error: 'Failed', review: 'Needs review' };

function refreshControls() {
  const locked = capturing || startingMic || processing || reviewPending;
  for (const name of modes) {
    byId(`${name}-mode`).disabled = locked;
  }
  record.disabled = startingMic || processing || reviewPending;
  note.disabled = processing || reviewPending;
  noteLanguage.disabled = locked;
  byId('platform').disabled = processing || reviewPending;
  const hasNote = mode === 'text' ? Boolean(note.value.trim()) : Boolean(recording);
  byId('process').disabled = locked || !hasNote || !noteLanguage.value;
}

function showError(message = '') {
  byId('error').textContent = message;
  byId('error').hidden = !message;
}

for (const name of modes) {
  byId(`${name}-mode`).addEventListener('click', () => {
    mode = name;
    for (const option of modes) {
      byId(`${option}-mode`).setAttribute('aria-pressed', String(option === mode));
      byId(`${option}-panel`).hidden = option !== mode;
    }
    showError();
    refreshControls();
    if (mode === 'text') note.focus();
  });
}
note.addEventListener('input', refreshControls);
noteLanguage.addEventListener('change', refreshControls);

function resetPreview() {
  preview.pause();
  preview.removeAttribute('src');
  preview.load();
  previewPlayer.hidden = true;
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = null;
  previewLength = 0;
  recording = null;
  updatePreview();
}

function formatTime(milliseconds) {
  const seconds = Math.floor(milliseconds / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function updatePreview() {
  const duration = Number.isFinite(preview.duration) ? preview.duration : previewLength;
  const elapsed = preview.currentTime;
  const position = formatTime(elapsed * 1000);
  const total = formatTime(duration * 1000);
  byId('preview-time').textContent = position;
  previewSeek.max = duration;
  previewSeek.value = Math.min(elapsed, duration);
  previewSeek.disabled = duration <= 0 || !preview.seekable.length;
  previewSeek.setAttribute('aria-valuetext', position + ' of ' + total);
  previewSeek.style.setProperty('--progress', (duration ? Math.min(100, elapsed / duration * 100) : 0) + '%');
  previewPlay.classList.toggle('is-playing', !preview.paused);
  previewPlay.setAttribute('aria-label', preview.paused ? 'Play recording' : 'Pause recording');
}

for (const event of ['loadedmetadata', 'durationchange', 'canplay', 'progress', 'timeupdate', 'play', 'pause', 'ended', 'seeked']) {
  preview.addEventListener(event, updatePreview);
}
preview.addEventListener('error', () => {
  if (!previewPlayer.hidden) showError('Unable to play this recording.');
});
previewPlay.addEventListener('click', async () => {
  if (!preview.paused) {
    preview.pause();
    return;
  }
  const source = previewUrl;
  try {
    await preview.play();
  } catch (error) {
    if (previewUrl === source && error.name !== 'AbortError') showError('Unable to play this recording.');
  }
});
previewSeek.addEventListener('input', () => {
  preview.currentTime = previewSeek.valueAsNumber;
  updatePreview();
});
previewVolume.addEventListener('input', () => {
  preview.volume = previewVolume.valueAsNumber;
});

function stopRecording() {
  if (recorder?.state === 'recording') recorder.stop();
}

function monitorWaveform(stream) {
  const AudioContext = window.AudioContext || window.webkitAudioContext;
  if (!AudioContext || reducedMotion.matches) return () => {};

  let context;
  let frame;
  try {
    context = new AudioContext();
    const analyser = context.createAnalyser();
    analyser.fftSize = 512;
    context.createMediaStreamSource(stream).connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    const levels = waveBars.map(() => .08);
    const samplesPerBar = Math.floor(samples.length / waveBars.length);
    const draw = () => {
      analyser.getFloatTimeDomainData(samples);
      waveBars.forEach((bar, index) => {
        let energy = 0;
        const start = index * samplesPerBar;
        for (let sample = start; sample < start + samplesPerBar; sample++) {
          energy += samples[sample] ** 2;
        }
        const amplitude = Math.max(.05, Math.min(1, Math.sqrt(energy / samplesPerBar) * 4));
        levels[index] += (amplitude - levels[index]) * .4;
        bar.style.setProperty('--level', reducedMotion.matches ? '.08' : levels[index].toFixed(3));
      });
      frame = requestAnimationFrame(draw);
    };
    context.resume().catch(() => {});
    draw();
  } catch {
    // Metering is optional. The existing recording works without Web Audio.
  }
  return () => {
    cancelAnimationFrame(frame);
    if (context) context.close().catch(() => {});
    for (const bar of waveBars) bar.style.removeProperty('--level');
  };
}

function setupRecorder(stream) {
  const mimeType = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus']
    .find((format) => MediaRecorder.isTypeSupported(format));
  recorder = new MediaRecorder(stream, mimeType ? { mimeType } : {});
  const chunks = [];
  let size = 0;
  let failed = false;
  let started;
  let timer;
  let stopMetering = () => {};
  const status = byId('record-status');
  const caption = record.querySelector('strong');

  recorder.addEventListener('dataavailable', ({ data }) => {
    if (data.size === 0 || failed) return;
    size += data.size;
    if (size > audioLimit) {
      failed = true;
      showError('The recording exceeds 25 MB. Try a shorter note.');
      stopRecording();
      return;
    }
    chunks.push(data);
  });
  recorder.addEventListener('error', () => {
    failed = true;
    showError('Recording failed. Check your microphone and try again.');
    stopRecording();
  });
  recorder.addEventListener('stop', () => {
    clearInterval(timer);
    stopMetering();
    stream.getTracks().forEach((track) => track.stop());
    capturing = false;
    recorder = null;
    record.classList.remove('is-recording');
    wave.classList.remove('recording');
    caption.textContent = 'Start recording';
    status.textContent = 'Ready to record.';
    if (!failed && chunks.length) {
      const type = chunks[0].type || mimeType || 'audio/webm';
      const ext = type.split(';')[0].split('/')[1];
      const fileExt = { mp4: 'mp4', ogg: 'ogg', webm: 'webm', wav: 'wav', mpeg: 'mp3' }[ext];
      if (fileExt) {
        recording = new File(chunks, `note.${fileExt}`, { type });
        previewUrl = URL.createObjectURL(recording);
        previewLength = (performance.now() - started) / 1000;
        preview.src = previewUrl;
        previewPlayer.hidden = false;
        updatePreview();
        caption.textContent = 'Record again';
        status.textContent = `Recording ready · ${formatTime(performance.now() - started)}`;
      } else {
        showError('This browser produced an unsupported audio format. Try the text input.');
      }
    } else if (!failed) {
      showError('The recording is empty. Try again.');
    }
    refreshControls();
  }, { once: true });

  recorder.start(250);
  started = performance.now();
  capturing = true;
  record.classList.add('is-recording');
  wave.classList.remove('settled');
  wave.classList.add('recording');
  stopMetering = monitorWaveform(stream);
  caption.textContent = 'Stop recording';
  status.textContent = 'Recording · 0:00';
  timer = setInterval(() => {
    const elapsed = performance.now() - started;
    status.textContent = `Recording · ${formatTime(elapsed)}`;
    if (elapsed >= timeLimit) stopRecording();
  }, 1000);
}

record.addEventListener('click', async () => {
  if (capturing) {
    stopRecording();
    return;
  }
  showError();
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
    showError('Microphone recording needs a supported browser on localhost or HTTPS. You can type your note.');
    return;
  }
  let stream;
  startingMic = true;
  refreshControls();
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    setupRecorder(stream);
    resetPreview();
  } catch (error) {
    stream?.getTracks().forEach((track) => track.stop());
    recorder = null;
    showError(error.name === 'NotAllowedError'
      ? 'Microphone access was denied. Allow access in your browser or type your note.'
      : 'Could not start the microphone. Check that it is available or type your note.');
  } finally {
    startingMic = false;
    refreshControls();
  }
});

function addText(parent, tag, text, language) {
  const element = document.createElement(tag);
  element.textContent = text;
  element.dir = 'auto';
  if (language) element.lang = language;
  parent.append(element);
  return element;
}

function addDate(parent, dueAt) {
  // Format the calendar's wall time without converting it to the browser's timezone.
  const parts = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2})(?::\d{2})?(Z|[+-]\d{2}:\d{2})?)?$/.exec(dueAt);
  let label = dueAt;
  if (parts) {
    const [, day, clock, offset] = parts;
    const wallTime = new Date(day + 'T' + (clock || '00:00') + ':00Z');
    if (!Number.isNaN(wallTime.getTime())) {
      const options = { dateStyle: 'medium', timeZone: 'UTC' };
      if (clock) options.timeStyle = 'short';
      label = new Intl.DateTimeFormat('en', options).format(wallTime);
      if (offset) label += ' · ' + (offset === 'Z' ? 'UTC' : 'UTC' + offset);
    }
  }
  const date = addText(parent, 'time', label);
  date.dateTime = dueAt;
  date.dir = 'ltr';
  date.className = 'task-date';
}

function addNotionLink(parent, url, label) {
  const link = addText(parent, 'a', label);
  link.className = 'notion-link';
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  const arrow = document.createElement('span');
  arrow.className = 'notion-arrow';
  arrow.setAttribute('aria-hidden', 'true');
  link.append(arrow);
  return link;
}

function showResult(payload, intent, language, result) {
  const labels = actionTitles[language] || actionTitles.en;
  if (intent === 'task') {
    addText(payload, 'strong', labels.task, language === 'ar' ? 'ar' : 'en');
    addText(payload, 'p', result.task, language);
    if (result.due_at) addDate(payload, result.due_at);
    if (result.notion_url) {
      addNotionLink(payload, result.notion_url, language === 'ar' ? 'فتح في Notion' : 'Open in Notion');
    } else if (result.notion_error) {
      addText(payload, 'p', result.notion_error);
    }
    addTask(result);
  } else if (intent === 'content') {
    addText(payload, 'strong', labels[result.platform], language === 'ar' ? 'ar' : 'en');
    addText(payload, 'p', result.caption, language);
  } else {
    addText(payload, 'p', result.summary, language);
    if (result.key_points.length) {
      addText(payload, 'strong', labels.summary, language === 'ar' ? 'ar' : 'en');
      const list = document.createElement('ul');
      list.dir = language === 'ar' ? 'rtl' : 'ltr';
      for (const point of result.key_points) addText(list, 'li', point, language);
      payload.append(list);
    }
  }
}

function showTaskReview(step, payload, draft) {
  reviewPending = true;
  addText(payload, 'p', draft.clarification, draft.language);
  const reviewForm = document.createElement('form');
  reviewForm.className = 'review-form';
  payload.append(reviewForm);

  function field(name, label, type, value) {
    const input = document.createElement('input');
    input.id = `review-${name}`;
    input.type = type;
    input.value = value;
    addText(reviewForm, 'label', label).htmlFor = input.id;
    reviewForm.append(input);
    return input;
  }

  const title = field('title', 'Task title', 'text', draft.title);
  title.dir = 'auto';
  title.required = true;
  title.maxLength = 2000;
  const date = field('date', `Date (${draft.timezone})`, 'date', draft.due_at?.slice(0, 10) || '');
  const time = field('time', 'Time', 'time', draft.due_at?.slice(11, 16) || '');
  const controls = document.createElement('div');
  controls.className = 'review-controls';
  reviewForm.append(controls);
  const approve = addText(controls, 'button', 'Confirm and save');
  approve.type = 'submit';
  approve.className = 'primary';
  const discard = addText(controls, 'button', 'Discard draft');
  discard.type = 'button';
  const feedback = addText(reviewForm, 'p', '');
  feedback.className = 'error';
  feedback.setAttribute('role', 'alert');
  const endpoint = `/api/task-reviews/${encodeURIComponent(draft.id)}`;

  async function finish(approval) {
    for (const control of reviewForm.elements) control.disabled = true;
    feedback.textContent = '';
    step.querySelector('.status').textContent = statusLabels.running;
    try {
      const response = await fetch(approval ? `${endpoint}/approve` : endpoint, approval ? {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(approval),
      } : { method: 'DELETE' });
      if (!response.ok) {
        const { detail } = await response.json();
        throw new Error(typeof detail === 'string' ? detail : 'Check the draft fields and try again.');
      }
      const result = approval ? await response.json() : null;
      payload.replaceChildren();
      step.dataset.status = result ? 'done' : 'skipped';
      step.querySelector('.status').textContent = result ? statusLabels.done : 'Discarded';
      byId('pipeline-status').textContent = result ? 'Task saved.' : 'Draft discarded.';
      if (result) showResult(payload, 'task', draft.language, result);
      else payload.hidden = true;
      reviewPending = false;
      refreshControls();
    } catch (error) {
      feedback.textContent = error.message || 'Could not finish reviewing the draft.';
      step.querySelector('.status').textContent = statusLabels.review;
      for (const control of reviewForm.elements) control.disabled = false;
    }
  }

  reviewForm.addEventListener('submit', (event) => {
    event.preventDefault();
    if (time.value && !date.value) {
      feedback.textContent = 'Choose a date for this time, or clear the time to save without a schedule.';
      date.focus();
      return;
    }
    const dueAt = date.value && time.value ? `${date.value}T${time.value}` : date.value || null;
    finish({ title: title.value.trim(), due_at: dueAt });
  });
  discard.addEventListener('click', () => finish(null));
  title.focus();
}

function addTask(task) {
  const list = byId('task-list');
  if ([...list.children].some((item) => item.dataset.id === task.id)) return;
  const item = document.createElement('li');
  item.dataset.id = task.id;
  const row = document.createElement('div');
  row.className = 'task-row';
  item.append(row);
  addText(row, 'span', task.task, task.language).className = 'task-title';
  if (task.due_at) addDate(row, task.due_at);
  if (task.notion_url) {
    addNotionLink(row, task.notion_url, 'Open in Notion').classList.add('task-link');
  }
  list.prepend(item);
  byId('task-count').textContent = list.children.length;
  byId('task-empty').hidden = true;
}

async function loadTasks() {
  try {
    const response = await fetch('/api/tasks', { cache: 'no-store' });
    if (!response.ok) return;
    const tasks = await response.json();
    tasks.reverse().forEach(addTask);
  } catch {
    // Successful task results can still update the list directly.
  }
}

async function* readEvents(response) {
  let buffer = '';
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) if (line) yield JSON.parse(line);
    }
    if (buffer.trim()) yield JSON.parse(buffer);
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (byId('process').disabled) return;
  showError();
  wave.classList.remove('settled');
  byId('pipeline-status').textContent = 'Processing note.';
  const data = new FormData(form);
  if (mode === 'text') data.set('text', note.value.trim());
  else data.set('audio', recording);
  processing = true;
  refreshControls();
  for (const step of steps) {
    step.removeAttribute('data-status');
    step.querySelector('.status').textContent = 'Waiting';
    const payload = step.querySelector('.payload');
    payload.replaceChildren();
    payload.hidden = true;
  }
  let classification;
  let finished = false;
  try {
    const response = await fetch('/api/process', { method: 'POST', body: data });
    if (!response.ok) {
      const { detail } = await response.json();
      throw new Error(typeof detail === 'string' ? detail : 'Check your note and try again.');
    }
    for await (const update of readEvents(response)) {
      const step = steps.find((item) => item.dataset.stage === update.stage);
      if (!step) continue;
      step.dataset.status = update.status;
      step.querySelector('.status').textContent = statusLabels[update.status];
      byId('pipeline-status').textContent = step.querySelector('h3').textContent + '. ' + statusLabels[update.status] + '.';
      const payload = step.querySelector('.payload');
      if (update.text) {
        if (mode === 'voice' && update.stage === 'transcription') wave.classList.add('settled');
        payload.hidden = false;
        payload.textContent = update.text;
      }
      if (update.classification) {
        classification = update.classification;
        payload.hidden = false;
        payload.textContent = JSON.stringify(classification, null, 2);
      }
      if (update.result) {
        payload.hidden = false;
        showResult(payload, classification.intent, classification.language, update.result);
        finished = true;
      }
      if (update.draft) {
        payload.hidden = false;
        showTaskReview(step, payload, update.draft);
        finished = true;
      }
      if ((update.result || update.draft) && !reducedMotion.matches) {
        payload.animate([{ clipPath: 'inset(0 0 100% 0)' }, { clipPath: 'inset(0)' }], {
          duration: 220,
          easing: 'ease-out',
        });
      }
      if (update.status === 'error') throw new Error(update.message);
    }
    if (!finished) throw new Error('The response ended before the result arrived. Try again.');
  } catch (error) {
    const active = steps.find((step) => step.dataset.status === 'running');
    if (active) {
      active.dataset.status = 'error';
      active.querySelector('.status').textContent = statusLabels.error;
    }
    showError(error.message || 'Could not process the note. Try again.');
  } finally {
    processing = false;
    refreshControls();
  }
});

refreshControls();
loadTasks();
