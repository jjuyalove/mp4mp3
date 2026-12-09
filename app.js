/* 영상에서 소리만 빼기 — 시니어용 단일 화면 앱
 * 모든 처리는 브라우저 안에서만 (업로드 없음)
 * MP3 128kbps (lamejs, 저장소에 포함) → 실패하면 WAV 16bit 자동 대체
 */
(function () {
  'use strict';

  var MAX_SECONDS = 60 * 60;                      // 60분
  var MP3_KBPS = 128;
  var LAME_RATES = [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000];

  function $(id) { return document.getElementById(id); }

  var els = {
    viewApp: $('viewApp'),
    viewKakao: $('viewKakao'),
    viewComplete: $('viewComplete'),
    btnChrome: $('btnChrome'),
    chromeHint: $('chromeHint'),

    input: $('fileInput'),
    pick: $('pickBtn'),
    save: $('saveBtn'),
    reset: $('resetBtn'),

    card: $('card'),
    icon: $('statusIcon'),
    status: $('statusText'),
    fileLine: $('fileLine'),
    sub: $('subText'),
    progress: $('progressWrap'),
    bar: $('progressBar'),
    pct: $('progressPct'),

    completeAudio: $('completeAudio'),
    completeNote: $('completeNote'),
    btnShare: $('btnShare'),
    btnHome: $('btnHome'),
    shareHint: $('shareHint')
  };

  /* ---------------- 상태 ---------------- */
  var token = 0;                 // 작업 세대. 다르면 취소된 작업
  var busy = false;
  var elapsedTimer = null;

  var job = {
    file: null,
    buffer: null,
    ctx: null,
    blob: null,                  // 완성된 소리 파일
    kind: '',                    // 'mp3' | 'wav'
    url: null,                   // blob URL (듣기·공유)
    name: ''                     // 저장 파일 이름
  };

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function cancelled() { var e = new Error('cancelled'); e.cancelled = true; return e; }
  function check(my) { if (my !== token) throw cancelled(); }

  /* ---------------- 화면 표시 ---------------- */
  function setStatus(icon, text, sub, tone) {
    els.icon.textContent = icon;
    els.status.textContent = text;
    els.sub.textContent = sub || '';
    els.card.classList.toggle('is-error', tone === 'error');
    els.card.classList.toggle('is-ok', tone === 'ok');
  }

  function setFileLine(name) {
    els.fileLine.textContent = name || '';
    els.fileLine.title = name || '';
  }

  function progressOff() {
    els.progress.hidden = true;
    els.progress.classList.remove('is-indet');
    els.bar.style.width = '0%';
    els.pct.textContent = '';
  }

  function progressIndet() {
    els.progress.hidden = false;
    els.progress.classList.add('is-indet');
    els.bar.style.width = '';
  }

  function progressSet(ratio, label) {
    els.progress.hidden = false;
    els.progress.classList.remove('is-indet');
    var p = Math.max(0, Math.min(1, ratio || 0));
    els.bar.style.width = (p * 100).toFixed(1) + '%';
    els.pct.textContent = label != null ? label : Math.floor(p * 100) + '%';
  }

  function setBusy(on) {
    busy = on;
    els.pick.classList.toggle('is-off', on);
    els.pick.setAttribute('aria-disabled', on ? 'true' : 'false');
    els.pick.tabIndex = on ? -1 : 0;
    els.save.disabled = on || !job.blob;
    // '다시 하기'는 처리 중에도 살아 있어 언제든 처음으로 돌아갈 수 있다
  }

  function startElapsed() {
    stopElapsed();
    var t0 = Date.now();
    elapsedTimer = setInterval(function () {
      var s = Math.floor((Date.now() - t0) / 1000);
      if (s >= 2) els.pct.textContent = '조금 걸려요 · ' + s + '초';
    }, 500);
  }
  function stopElapsed() {
    if (elapsedTimer) { clearInterval(elapsedTimer); elapsedTimer = null; }
  }

  function initialScreen() {
    setStatus('🎬', '영상을 골라 주세요', '사진첩에서 영상을 고르면 소리만 뽑아 드려요');
    setFileLine('');
    progressOff();
    setBusy(false);
  }

  /* ---------------- 카톡 인앱 브라우저 안내 ---------------- */
  function chromeUrl() {
    var u = new URL(location.href);
    u.hash = '';
    u.searchParams.set('chrome', '1');
    return u.href;
  }

  function openInChrome() {
    var url = chromeUrl();
    try {
      var u = new URL(url);
      var path = u.host + u.pathname + u.search;
      var intent = 'intent://' + path + '#Intent;scheme=https;package=com.android.chrome;end';
      location.href = intent;
    } catch (e) { /* 무시 */ }
    // 안드로이드가 아니거나 인텐트가 안 먹는 경우: 1.2초 뒤 크롬용 주소로 이동
    setTimeout(function () { location.href = url; }, 1200);
    // 그래도 카톡에 남아 있으면 ⋮ 안내를 진하게
    setTimeout(function () {
      if (/KAKAOTALK/i.test(navigator.userAgent)) els.chromeHint.classList.add('is-urgent');
    }, 2600);
  }

  function bootView() {
    var isKakao = /KAKAOTALK/i.test(navigator.userAgent);
    var forceChrome = /(^|[?&])chrome=1(&|$)/.test(location.search);
    if (isKakao && !forceChrome) {
      els.viewKakao.hidden = false;
      els.viewApp.hidden = true;
    } else {
      els.viewKakao.hidden = true;
      els.viewApp.hidden = false;
    }
  }

  /* ---------------- 디코딩 ---------------- */
  function makeCtx(rate) {
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) throw new Error('AudioContext 없음');
    if (rate) {
      try { return new AC({ sampleRate: rate }); } catch (e) { /* 아래 기본값 */ }
    }
    return new AC();
  }

  function decodeWith(ctx, arrayBuffer) {
    return new Promise(function (resolve, reject) {
      var settled = false;
      function ok(b) { if (!settled) { settled = true; resolve(b); } }
      function no(e) { if (!settled) { settled = true; reject(e || new Error('decode')); } }
      var ret;
      try { ret = ctx.decodeAudioData(arrayBuffer, ok, no); }
      catch (e) { no(e); return; }
      if (ret && typeof ret.then === 'function') ret.then(ok, no);
    });
  }

  // 영상 길이를 먼저 확인 (디코딩 전에 → 긴 영상이 메모리를 잡아먹지 않게)
  function readDuration(file) {
    return new Promise(function (resolve) {
      var v = document.createElement('video');
      v.preload = 'metadata';
      v.muted = true;
      v.playsInline = true;
      v.setAttribute('playsinline', '');
      var url = URL.createObjectURL(file);
      var done = false;
      function finish(val) {
        if (done) return;
        done = true;
        clearTimeout(guard);
        v.removeAttribute('src');
        try { v.load(); } catch (e) {}
        setTimeout(function () { URL.revokeObjectURL(url); }, 0);
        resolve(val);
      }
      var guard = setTimeout(function () { finish(null); }, 5000);
      v.addEventListener('loadedmetadata', function () {
        var d = v.duration;
        finish(typeof d === 'number' && isFinite(d) && d > 0 ? d : null);
      });
      v.addEventListener('error', function () { finish(null); });
      v.src = url;
    });
  }

  // 소리 트랙이 아예 없는지 확인 (디코딩이 실패했을 때만)
  function hasAudioTrack(file) {
    return new Promise(function (resolve) {
      var v = document.createElement('video');
      v.preload = 'auto';
      v.muted = true;
      v.playsInline = true;
      v.setAttribute('playsinline', '');
      var url = URL.createObjectURL(file);
      var done = false;

      function finish(val) {
        if (done) return;
        done = true;
        try { v.pause(); } catch (e) {}
        v.removeAttribute('src');
        try { v.load(); } catch (e) {}
        setTimeout(function () { URL.revokeObjectURL(url); }, 0);
        resolve(val);
      }

      var guard = setTimeout(function () { finish(null); }, 6000);

      v.addEventListener('loadeddata', function () {
        clearTimeout(guard);
        var count = null;
        try {
          if (typeof v.captureStream === 'function') {
            var st = v.captureStream();
            count = st.getAudioTracks().length;
            var tr = st.getTracks();
            for (var i = 0; i < tr.length; i++) { try { tr[i].stop(); } catch (e) {} }
          }
        } catch (e) { count = null; }

        if (count !== null && count > 0) { finish(true); return; }

        // 크롬: 실제로 디코딩된 오디오 바이트 수로 한 번 더 확인
        try {
          var p = v.play();
          if (p && p.catch) p.catch(function () {});
        } catch (e) {}
        setTimeout(function () {
          var bytes = typeof v.webkitAudioDecodedByteCount === 'number' ? v.webkitAudioDecodedByteCount : null;
          if (count !== null) finish(count > 0);
          else if (bytes !== null) finish(bytes > 0);
          else finish(null);
        }, 700);
      });

      v.addEventListener('error', function () { clearTimeout(guard); finish(false); });
      v.src = url;
    });
  }

  // 조용한(무음) 트랙인지 검사
  function isSilent(buf) {
    var chs = buf.numberOfChannels;
    var len = buf.length;
    if (!len) return true;
    var step = Math.max(1, Math.floor(len / 120000));
    var max = 0, sum = 0, n = 0;
    for (var c = 0; c < chs; c++) {
      var d = buf.getChannelData(c);
      for (var i = 0; i < len; i += step) {
        var v = d[i] < 0 ? -d[i] : d[i];
        if (v > max) max = v;
        sum += v * v; n++;
      }
    }
    var rms = Math.sqrt(sum / Math.max(1, n));
    return max < 0.0015 || rms < 0.0004;
  }

  /* ---------------- MP3 / WAV 만들기 ---------------- */
  function f2i(s) {
    if (s > 1) s = 1; else if (s < -1) s = -1;
    return s < 0 ? s * 0x8000 : s * 0x7fff;
  }

  async function encodeMp3(buf, my, onProgress) {
    var lame = window.lamejs;
    if (!lame || typeof lame.Mp3Encoder !== 'function') throw new Error('lamejs 없음');
    var rate = buf.sampleRate;
    if (LAME_RATES.indexOf(rate) < 0) throw new Error('지원하지 않는 샘플레이트: ' + rate);

    var ch = buf.numberOfChannels > 1 ? 2 : 1;
    var L = buf.getChannelData(0);
    var R = buf.numberOfChannels > 1 ? buf.getChannelData(1) : L;

    var enc = new lame.Mp3Encoder(ch, rate, MP3_KBPS);
    var total = buf.length;
    var BLOCK = 1152;
    var l16 = new Int16Array(BLOCK);
    var r16 = ch === 2 ? new Int16Array(BLOCK) : null;
    var chunks = [];
    var i = 0;
    var lastPaint = performance.now();

    while (i < total) {
      check(my);
      var n = Math.min(BLOCK, total - i);
      var lb = n === BLOCK ? l16 : new Int16Array(n);
      for (var k = 0; k < n; k++) lb[k] = f2i(L[i + k]);
      var out;
      if (ch === 2) {
        var rb = n === BLOCK ? r16 : new Int16Array(n);
        for (var k2 = 0; k2 < n; k2++) rb[k2] = f2i(R[i + k2]);
        out = enc.encodeBuffer(lb, rb);
      } else {
        out = enc.encodeBuffer(lb);
      }
      if (out && out.length > 0) chunks.push(new Uint8Array(out));
      i += n;

      if (performance.now() - lastPaint > 70) {
        lastPaint = performance.now();
        onProgress(i / total);
        await sleep(0);
      }
    }
    var tail = enc.flush();
    if (tail && tail.length > 0) chunks.push(new Uint8Array(tail));
    onProgress(1);
    enc = null;
    return new Blob(chunks, { type: 'audio/mpeg' });
  }

  async function encodeWav(buf, my, onProgress) {
    var ch = buf.numberOfChannels > 1 ? 2 : 1;
    var rate = buf.sampleRate;
    var total = buf.length;
    var blockAlign = ch * 2;
    var dataSize = total * blockAlign;

    var header = new ArrayBuffer(44);
    var dv = new DataView(header);
    function str(off, s) { for (var i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i)); }
    str(0, 'RIFF'); dv.setUint32(4, 36 + dataSize, true); str(8, 'WAVE');
    str(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true);
    dv.setUint16(22, ch, true); dv.setUint32(24, rate, true);
    dv.setUint32(28, rate * blockAlign, true); dv.setUint16(32, blockAlign, true);
    dv.setUint16(34, 16, true);
    str(36, 'data'); dv.setUint32(40, dataSize, true);

    var parts = [header];
    var L = buf.getChannelData(0);
    var R = buf.numberOfChannels > 1 ? buf.getChannelData(1) : L;
    var CHUNK = 16384;
    var i = 0;
    var lastPaint = performance.now();

    while (i < total) {
      check(my);
      var n = Math.min(CHUNK, total - i);
      var arr = new Int16Array(n * ch);
      for (var k = 0; k < n; k++) {
        arr[k * ch] = f2i(L[i + k]);
        if (ch > 1) arr[k * ch + 1] = f2i(R[i + k]);
      }
      parts.push(arr.buffer);
      i += n;
      if (performance.now() - lastPaint > 70) {
        lastPaint = performance.now();
        onProgress(i / total);
        await sleep(0);
      }
    }
    onProgress(1);
    return new Blob(parts, { type: 'audio/wav' });
  }

  function timeText(sec) {
    sec = Math.max(0, Math.round(sec));
    var m = Math.floor(sec / 60);
    var s = sec % 60;
    return m + '분 ' + (s < 10 ? '0' : '') + s + '초';
  }

  /* ---------------- 파일 처리 흐름 ---------------- */
  async function handleFile(file) {
    if (!file) return;

    // 이전 것 정리
    releaseAudio();
    var my = ++token;

    job.file = file;
    setFileLine(file.name);
    setBusy(true);
    els.card.classList.remove('is-ok', 'is-error');
    setStatus('⏳', '영상 확인 중이에요…', '소리를 찾고 있어요');
    progressIndet();
    els.pct.textContent = '';
    startElapsed();

    var type = (file.type || '').toLowerCase();
    if (type && type.indexOf('video/') !== 0 && type.indexOf('audio/') !== 0) {
      stopElapsed(); progressOff();
      setStatus('⚠️', '영상 파일이 아니에요', '다시 해 보세요', 'error');
      setBusy(false);
      return;
    }

    // 길이 먼저 확인 — 60분 넘으면 디코딩하지 않고 바로 안내
    var guessed = await readDuration(file);
    if (my !== token) return;
    if (guessed && guessed > MAX_SECONDS + 1) {
      stopElapsed(); progressOff();
      setStatus('⏰', '영상이 너무 길어요', '60분까지 할 수 있어요', 'error');
      setBusy(false);
      return;
    }

    var buf = null;

    // 1차: 44.1kHz 컨텍스트로 디코딩(MP3 인코더에 맞는 샘플레이트)
    try {
      job.ctx = makeCtx(44100);
      buf = await decodeWith(job.ctx, await file.arrayBuffer());
    } catch (e) {
      if (job.ctx) { try { job.ctx.close(); } catch (e2) {} job.ctx = null; }
    }

    if (my !== token) return;

    // 2차: 기본 샘플레이트 컨텍스트로 한 번 더 (일시적 실패 대비)
    if (!buf) {
      try {
        job.ctx = makeCtx(0);
        buf = await decodeWith(job.ctx, await file.arrayBuffer());
      } catch (e) {
        if (job.ctx) { try { job.ctx.close(); } catch (e2) {} job.ctx = null; }
      }
    }

    stopElapsed();
    if (my !== token) return;

    if (!buf || !buf.length) {
      progressOff();
      var hasAudio = await hasAudioTrack(file);
      if (my !== token) return;
      if (hasAudio === false) {
        setStatus('🔇', '이 영상에는 소리가 없어요', '소리가 들어 있는 영상을 골라 주세요', 'error');
      } else if (hasAudio === true) {
        setStatus('⚠️', '이 영상을 읽을 수 없어요', '다른 영상으로 다시 해 보세요', 'error');
      } else {
        setStatus('⚠️', '소리를 찾지 못했어요', '다시 해 보세요', 'error');
      }
      setBusy(false);
      return;
    }

    if (buf.duration > MAX_SECONDS + 0.5) {
      progressOff();
      setStatus('⏰', '영상이 너무 길어요', '60분까지 할 수 있어요', 'error');
      setBusy(false);
      return;
    }

    if (isSilent(buf)) {
      progressOff();
      setStatus('🔇', '이 영상에는 소리가 없어요', '소리가 들어 있는 영상을 골라 주세요', 'error');
      setBusy(false);
      return;
    }

    // 소리 만들기
    var dur = buf.duration;
    job.buffer = buf;
    setStatus('🎵', '소리 만드는 중이에요…', timeText(dur) + ' 짜리 영상');
    progressSet(0, '0%');

    function onProgress(r) { progressSet(r); }

    try {
      var made = null;
      try {
        made = { blob: await encodeMp3(buf, my, onProgress), kind: 'mp3' };
      } catch (e1) {
        if (e1 && e1.cancelled) throw e1;
        if (window.console && console.warn) console.warn('MP3 인코딩 실패 → WAV:', e1);
        progressSet(0, '0%');
        made = { blob: await encodeWav(buf, my, onProgress), kind: 'wav' };
      }
      if (my !== token) return;

      job.blob = made.blob;
      job.kind = made.kind;
      job.name = baseName(file.name) + '.' + (made.kind === 'mp3' ? 'mp3' : 'wav');
      if (job.url) URL.revokeObjectURL(job.url);
      job.url = URL.createObjectURL(made.blob);

      job.buffer = null;                 // 메모리 정리
      if (job.ctx) { try { job.ctx.close(); } catch (e) {} job.ctx = null; }

      progressOff();
      if (made.kind === 'mp3') {
        setStatus('✅', '소리 준비됐어요!', '아래 💾 소리 저장하기 를 눌러 주세요', 'ok');
      } else {
        setStatus('✅', '소리 준비됐어요!', 'MP3 대신 WAV 파일로 만들었어요. 저장해 주세요', 'ok');
      }
      setBusy(false);
      els.save.disabled = false;
    } catch (e) {
      if (e && e.cancelled) return;
      if (window.console && console.error) console.error(e);
      progressOff();
      setStatus('⚠️', '잘 안 됐어요', '다시 해 보세요', 'error');
      setBusy(false);
    }
  }

  function baseName(name) {
    var n = name || '소리';
    var dot = n.lastIndexOf('.');
    if (dot > 0) n = n.slice(0, dot);
    return n || '소리';
  }

  function releaseAudio() {
    stopElapsed();
    if (job.url) { URL.revokeObjectURL(job.url); job.url = null; }
    job.blob = null;
    job.kind = '';
    job.buffer = null;
    if (job.ctx) { try { job.ctx.close(); } catch (e) {} job.ctx = null; }
    try { els.completeAudio.pause(); } catch (e) {}
    els.completeAudio.removeAttribute('src');
  }

  function download(name, blob) {
    var url = job.url || URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { a.remove(); }, 500);
  }

  /* ---------------- 완료 화면 ---------------- */
  function showComplete() {
    els.completeAudio.src = job.url || '';
    els.completeNote.textContent = job.kind === 'wav' ? 'WAV 파일로 저장했어요' : 'MP3 파일로 저장했어요';
    els.completeNote.hidden = false;
    els.shareHint.hidden = true;
    els.shareHint.textContent = '';
    els.viewComplete.hidden = false;
    document.body.classList.add('is-complete');
    window.scrollTo(0, 0);
  }

  function hideComplete() {
    els.viewComplete.hidden = true;
    document.body.classList.remove('is-complete');
    try { els.completeAudio.pause(); } catch (e) {}
    els.completeAudio.removeAttribute('src');
  }

  async function onShare() {
    if (!job.blob) return;
    var file = null;
    try {
      file = new File([job.blob], job.name, { type: job.blob.type || 'audio/mpeg' });
    } catch (e) { file = null; }

    var canShareFiles = false;
    if (file && navigator.canShare) {
      try { canShareFiles = navigator.canShare({ files: [file] }); } catch (e) { canShareFiles = false; }
    }

    if (canShareFiles && navigator.share) {
      try {
        await navigator.share({ files: [file], title: '소리 저장 완료' });
        return;
      } catch (err) {
        if (err && err.name === 'AbortError') return;   // 취소해도 앱은 그대로
      }
    }
    els.shareHint.textContent = '파일에 저장했으니 카톡에서 파일 첨부로 보내 주세요';
    els.shareHint.hidden = false;
  }

  /* ---------------- 이벤트 ---------------- */
  els.input.addEventListener('change', function () {
    var f = els.input.files && els.input.files[0];
    els.input.value = '';                 // 같은 영상을 다시 골라도 동작
    if (f) handleFile(f);
  });

  els.pick.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); els.input.click(); }
  });

  els.save.addEventListener('click', async function () {
    if (busy || !job.blob) return;
    var my = token;
    setBusy(true);
    setStatus('💾', '저장하는 중이에요…', job.name);
    progressIndet();
    await sleep(320);
    if (my !== token) return;
    try { download(job.name, job.blob); } catch (e) { if (window.console) console.error(e); }
    progressOff();
    setStatus('🎉', '저장했어요!', job.name, 'ok');
    setBusy(false);
    showComplete();
  });

  els.reset.addEventListener('click', function () {
    token++;                        // 진행 중인 작업 취소
    busy = false;
    hideComplete();
    releaseAudio();
    job.file = null;
    job.name = '';
    els.input.value = '';
    initialScreen();
  });

  els.btnHome.addEventListener('click', function () { els.reset.click(); });
  els.btnShare.addEventListener('click', onShare);
  els.btnChrome.addEventListener('click', openInChrome);

  els.completeAudio.addEventListener('ended', function () {
    try { els.completeAudio.currentTime = 0; } catch (e) {}
  });

  window.addEventListener('pagehide', function () {
    if (job.url) URL.revokeObjectURL(job.url);
  });

  /* ---------------- 시작 ---------------- */
  bootView();
  initialScreen();
})();
