/* 동영상에서 음성(mp3)추출 — 시니어용 단일 화면 앱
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
    btnRetrySave: $('btnRetrySave'),
    btnShare: $('btnShare'),
    btnHome: $('btnHome'),
    shareHint: $('shareHint'),
    fileToast: $('fileToast')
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

  // setTimeout(0)은 1ms 넘게 늦게 깨어나므로, 읽기 콜백에 자리를 비켜 줄 때는 가벼운 tick을 쓴다
  var tick = (function () {
    var ch = new MessageChannel(), queue = [];
    ch.port1.onmessage = function () { var f = queue.shift(); if (f) f(); };
    return function () {
      return new Promise(function (res) { queue.push(res); ch.port2.postMessage(0); });
    };
  })();
  function cancelled() { var e = new Error('cancelled'); e.cancelled = true; return e; }
  function check(my) { if (my !== token) throw cancelled(); }

  /* ---------------- 화면 표시 ---------------- */
  function setStatus(icon, text, sub, tone) {
    els.icon.textContent = icon;
    els.status.textContent = text;
    els.sub.textContent = sub || '';
    els.card.classList.toggle('is-error', tone === 'error');
    els.card.classList.toggle('is-ok', tone === 'ok');
    els.card.hidden = false;          // 상태가 있을 때만 카드를 보여 준다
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
    // '다시 하기'는 처리 중에도 살아 있어 언제든 처음으로 돌아갈 수 있다
  }

  function startElapsed() {
    stopElapsed();
    var t0 = Date.now();
    elapsedTimer = setInterval(function () {
      if (!els.progress.hidden && !els.progress.classList.contains('is-indet')) return;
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
    els.card.hidden = true;           // 첫 화면에는 제목과 버튼만
  }

  /* ---------------- 카톡 인앱 브라우저 안내 ---------------- */
  function isAndroid() { return /Android/i.test(navigator.userAgent); }

  // 카톡 안에서 안드로이드 크롬을 바로 부르는 인텐트 주소.
  // 크롬이 이 주소를 열면 ?chrome=1 없이 앱 화면이 그대로 나온다.
  function chromeIntent() {
    try {
      var u = new URL(location.href);
      u.hash = '';
      u.searchParams.delete('chrome');          // 카톡 안에서 억지로 앱을 열게 만들던 파라미터
      var scheme = u.protocol === 'http:' ? 'http' : 'https';
      return 'intent://' + u.host + u.pathname + u.search +
        '#Intent;scheme=' + scheme + ';package=com.android.chrome;end';
    } catch (e) {
      return null;
    }
  }

  // 카톡이 자동으로 시도하는 한 번. 안드로이드가 아니면 아무 것도 하지 않는다
  function autoOpenChrome() {
    if (!isAndroid()) return;                   // 아이폰은 인텐트가 없어 ⋮ 안내를 쓴다
    var intent = chromeIntent();
    if (!intent) return;
    try { location.href = intent; } catch (e) { /* 무시 */ }
    // 인텐트가 막혀 카톡에 그대로 남아도 크롬용 주소로 넘기지 않는다 —
    // 카톡 안에서 앱이 열리면 저장이 실패하기 때문. 안내 화면이 그대로 남는다.
  }

  // '크롬으로 열기' 버튼을 눌렀을 때 (자동 시도가 막힌 경우의 두 번째 기회)
  function openInChrome() {
    if (isAndroid()) {
      var intent = chromeIntent();
      if (intent) {
        try { location.href = intent; } catch (e) { /* 무시 */ }
        return;
      }
    }
    // 아이폰 등 인텐트를 못 쓰는 경우: 오른쪽 위 ⋮ 안내를 진하게
    els.chromeHint.classList.add('is-urgent');
  }

  // 첫 화면이 다 그려진 뒤에 한 번 부른다 (그리기 전에 넘기면 막혔을 때 안내 화면이 덜 그려진다)
  function scheduleAutoChrome() {
    var sent = false;
    function go() { if (sent) return; sent = true; autoOpenChrome(); }
    if (document.readyState === 'complete') { setTimeout(go, 0); return; }
    window.addEventListener('load', function () { setTimeout(go, 0); }, { once: true });
    setTimeout(go, 400);                // load를 오래 기다리지는 않는다
  }

  function bootView() {
    var isKakao = /KAKAOTALK/i.test(navigator.userAgent);
    var forceChrome = /(^|[?&])chrome=1(&|$)/.test(location.search);
    if (isKakao && !forceChrome) {
      els.viewKakao.hidden = false;
      els.viewApp.hidden = true;
      // 카톡 링크를 누르자마자 크롬으로 넘어가도록 한 번 자동으로 시도한다.
      // 막혀서 카톡에 남으면 이 안내 화면이 그대로 남아 '크롬으로 열기' 버튼을 쓴다.
      scheduleAutoChrome();
      return;
    }
    els.viewKakao.hidden = true;
    els.viewApp.hidden = false;
  }

  /* ================= MP4(ISOBMFF) 빠른 길 =================
   * 영상을 통째로 읽지 않는다.
   *  1) top-level 박스만 훑어 moov 위치를 찾고 (mdat 본문은 건너뜀)
   *  2) moov 안의 표(mvhd/mdhd/stbl)만 읽어 오디오 샘플의 바이트 위치를 계산
   *  3) 그 위치들만 file.slice()로 읽어 WebCodecs AudioDecoder로 디코딩
   * 영상 프레임은 한 바이트도 메모리에 올리지 않는다.
   */
  var ASC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

  /* 읽기 예산
   * 안드로이드 크롬의 content:// 영상은 file.slice() 한 번마다 IPC 비용이 붙어서,
   * 오디오 바이트만 잘게 수천 번 읽으면 몇십 초가 걸린다.
   * 그래서 '몇십 번의 넓은 구간'으로 읽고 그 안에서 오디오 샘플만 골라 쓴다.
   * (영상 바이트는 읽기만 하고 디코더에는 넘기지 않는다) */
  var MAX_READS = 40;          // slice() 요청 수 상한
  var PIECE_MIN = 1 << 20;     // 조각 최소 1MB
  var PIECE_MAX = 12 << 20;    // 조각 최대 12MB (한 번에 메모리에 잡히는 양)
  var SMALL_FILE = 16 << 20;   // 16MB 이하 파일은 통째로 한 번에

  function isoLike(file) {
    var n = (file.name || '').toLowerCase();
    if (/\.(mp4|m4v|mov|m4a|3gp|3g2)$/.test(n)) return true;
    var t = (file.type || '').toLowerCase();
    return /^(video|audio)\/(mp4|quicktime|x-m4a|3gpp)$/.test(t);
  }

  function readBytes(file, start, end) {
    return file.slice(start, end).arrayBuffer().then(function (b) { return new Uint8Array(b); });
  }

  function u32(u8, o) { return ((u8[o] << 24) | (u8[o + 1] << 16) | (u8[o + 2] << 8) | u8[o + 3]) >>> 0; }
  function u16(u8, o) { return (u8[o] << 8) | u8[o + 1]; }
  function u64(u8, o) { return u32(u8, o) * 4294967296 + u32(u8, o + 4); }
  function fourcc(u8, o) {
    return String.fromCharCode(u8[o], u8[o + 1], u8[o + 2], u8[o + 3]);
  }

  // 한 구간의 박스 목록 (헤더만 해석)
  function boxesIn(u8, start, end) {
    var list = [], p = start, n = 0;
    while (p + 8 <= end && n++ < 20000) {
      var size = u32(u8, p);
      var type = fourcc(u8, p + 4);
      var hdr = 8;
      if (size === 1) {
        if (p + 16 > end) break;
        size = u64(u8, p + 8);
        hdr = 16;
      } else if (size === 0) {
        size = end - p;
      }
      if (size < hdr || p + size > end) break;
      list.push({ type: type, body: p + hdr, end: p + size });
      p += size;
    }
    return list;
  }

  function pickBox(list, type) {
    for (var i = 0; i < list.length; i++) if (list[i].type === type) return list[i];
    return null;
  }

  function findBoxDeep(u8, start, end, type, depth) {
    var kids = boxesIn(u8, start, end);
    var hit = pickBox(kids, type);
    if (hit) return hit;
    if ((depth || 0) > 2) return null;
    for (var i = 0; i < kids.length; i++) {
      if (kids[i].type === 'wave' || kids[i].type === 'sinf') {
        var deep = findBoxDeep(u8, kids[i].body, kids[i].end, type, (depth || 0) + 1);
        if (deep) return deep;
      }
    }
    return null;
  }

  // 파일 앞에서부터 박스 헤더만 읽어 moov를 찾는다 (mdat은 크기만 보고 건너뜀)
  async function findMoov(file) {
    var p = 0, size = file.size, n = 0;
    while (p + 8 <= size && n++ < 64) {
      var head = await readBytes(file, p, Math.min(size, p + 16));
      if (head.length < 8) return null;
      var len = u32(head, 0);
      var type = fourcc(head, 4);
      var hdr = 8;
      if (len === 1) {
        if (head.length < 16) return null;
        len = u64(head, 8);
        hdr = 16;
      } else if (len === 0) {
        len = size - p;
      }
      if (len < hdr || p + len > size) return null;
      if (type === 'moov') return { start: p, end: p + len };
      p += len;
    }
    return null;
  }

  /* --- esds(오디오 설정) 해석 --- */
  function descHeader(u8, off, end) {
    var tag = u8[off++];
    var size = 0, b, n = 0;
    while (off < end && n++ < 4) {
      b = u8[off++];
      size = (size << 7) | (b & 0x7f);
      if (!(b & 0x80)) break;
    }
    return { tag: tag, size: size, body: off, next: Math.min(end, off + size) };
  }

  function findDesc(u8, off, end, tag) {
    var n = 0;
    while (off + 2 <= end && n++ < 16) {
      var at = off;
      var d = descHeader(u8, at, end);
      if (d.tag === tag) return d;
      off = d.next;
      if (off <= at) break;
    }
    return null;
  }

  function parseEsds(u8, box) {
    var es = findDesc(u8, box.body + 4, box.end, 3);   // ES_Descriptor
    if (!es || es.body + 3 > es.next) return null;
    var flags = u8[es.body + 2];
    var p = es.body + 3;
    if (flags & 0x80) p += 2;                          // dependsOn_ES_ID
    if (flags & 0x40) p += 1 + u8[p];                   // URL
    if (flags & 0x20) p += 2;                          // OCR_ES_Id
    var dc = findDesc(u8, p, es.next, 4);               // DecoderConfigDescriptor
    if (!dc) return null;
    var oti = u8[dc.body];
    var asc = null;
    var dsi = descHeader(u8, dc.body + 13, dc.next);     // DecoderSpecificInfo
    if (dsi.tag === 5 && dsi.next > dsi.body) asc = u8.slice(dsi.body, dsi.next);
    return { oti: oti, asc: asc };
  }

  function codecName(oti, asc) {
    if (oti === 0x69 || oti === 0x6b) return 'mp3';
    var aot = 2;
    if (asc && asc.length) {
      aot = asc[0] >> 3;
      if (aot === 31 && asc.length > 1) aot = 32 + (((asc[0] & 0x07) << 3) | (asc[1] >> 5));
    }
    return 'mp4a.' + oti.toString(16) + '.' + aot;
  }

  /* --- moov → 길이 + 오디오 트랙 표 --- */
  function moovDuration(u8, moov) {
    var mvhd = pickBox(boxesIn(u8, moov.body, moov.end), 'mvhd');
    if (!mvhd) return null;
    var v = u8[mvhd.body];
    var ts = v === 1 ? u32(u8, mvhd.body + 20) : u32(u8, mvhd.body + 12);
    var dur = v === 1 ? u64(u8, mvhd.body + 24) : u32(u8, mvhd.body + 16);
    if (!ts || !dur || dur === 4294967295) return null;
    return dur / ts;
  }

  // mvhd가 없거나 64비트 길이를 쓰는 파일을 위해, 오디오 시간표(stts)로 길이를 구한다
  function trackSeconds(audio) {
    if (!audio || !audio.timescale) return null;
    var units = 0;
    for (var i = 0; i < audio.stts.length; i++) units += audio.stts[i].count * audio.stts[i].delta;
    var sec = units / audio.timescale;
    return sec > 0 && isFinite(sec) ? sec : null;
  }

  function parseStbl(u8, stbl, mdhd) {
    var kids = boxesIn(u8, stbl.body, stbl.end);
    var stsd = pickBox(kids, 'stsd'), stts = pickBox(kids, 'stts'), stsc = pickBox(kids, 'stsc');
    var stsz = pickBox(kids, 'stsz'), stz2 = pickBox(kids, 'stz2');
    var stco = pickBox(kids, 'stco'), co64 = pickBox(kids, 'co64');
    if (!stsd || (!stsz && !stz2) || (!stco && !co64) || !stsc || !stts) return null;

    var mv = u8[mdhd.body];
    var mdTs = mv === 1 ? u32(u8, mdhd.body + 20) : u32(u8, mdhd.body + 12);
    if (!mdTs) return null;

    // stsd: 첫 번째 오디오 샘플 항목
    if (u32(u8, stsd.body + 4) < 1) return null;
    var entryStart = stsd.body + 8;
    if (entryStart + 36 > stsd.end) return null;
    var entrySize = u32(u8, entryStart);
    var entryEnd = Math.min(entryStart + entrySize, stsd.end);
    var entryType = fourcc(u8, entryStart + 4);

    var channels = u16(u8, entryStart + 24) || 2;
    var rate = u32(u8, entryStart + 32) / 65536;
    var ver = u16(u8, entryStart + 16);
    var extra = ver === 1 ? 16 : ver === 2 ? 36 : 0;
    var childStart = Math.min(entryStart + 36 + extra, entryEnd);
    var entryKids = boxesIn(u8, childStart, entryEnd);

    var esds = pickBox(entryKids, 'esds') || findBoxDeep(u8, childStart, entryEnd, 'esds', 0);
    var parsed = esds ? parseEsds(u8, esds) : null;
    var codec = parsed ? codecName(parsed.oti, parsed.asc) : (entryType === 'mp4a' ? 'mp4a.40.2' : entryType);
    if (!parsed && entryType !== 'mp4a') return null;    // AAC 외(ALAC 등)는 느린 길로
    var asc = parsed && parsed.asc ? parsed.asc : null;

    // ASC 안의 샘플레이트가 있으면 그쪽이 실제 출력 레이트 (AOT 5비트 + 인덱스 4비트)
    if (asc && asc.length >= 2) {
      var idx = ((asc[0] & 0x07) << 1) | (asc[1] >> 7);
      if (idx < ASC_RATES.length && (!rate || Math.abs(ASC_RATES[idx] - rate) > 1)) rate = ASC_RATES[idx];
    }

    // 샘플 크기
    var sizeFixed = 0, sizeCount = 0, sizeStart = 0, packed = 0;
    if (stsz) {
      sizeFixed = u32(u8, stsz.body + 4);
      sizeCount = u32(u8, stsz.body + 8);
      sizeStart = stsz.body + 12;
      if (sizeStart + sizeCount * 4 > stsz.end && !sizeFixed) return null;
    } else {
      packed = u8[stz2.body + 7];
      sizeCount = u32(u8, stz2.body + 8);
      sizeStart = stz2.body + 12;
      if (!packed) return null;
    }
    if (!sizeCount) return null;

    function sizeAt(i) {
      if (sizeFixed) return sizeFixed;
      if (!packed) return u32(u8, sizeStart + i * 4);      // stsz 32비트 표
      if (packed === 16) return u16(u8, sizeStart + i * 2);
      if (packed === 8) return u8[sizeStart + i];
      if (packed === 4) { var b = u8[sizeStart + (i >> 1)]; return (i & 1) ? (b & 0x0f) : (b >> 4); }
      return 0;
    }

    // 청크별 샘플 수
    var chunkCount = stco ? u32(u8, stco.body + 4) : u32(u8, co64.body + 4);
    if (!chunkCount) return null;
    var scCount = u32(u8, stsc.body + 4);
    if (!scCount) return null;
    var chunkSamples = new Uint32Array(chunkCount);
    for (var k = 0; k < scCount; k++) {
      var first = u32(u8, stsc.body + 8 + k * 12);
      var spc = u32(u8, stsc.body + 8 + k * 12 + 4);
      var nextFirst = k + 1 < scCount ? u32(u8, stsc.body + 8 + (k + 1) * 12) : chunkCount + 1;
      var to = Math.min(nextFirst - 1, chunkCount);
      for (var c = first; c <= to; c++) if (c >= 1) chunkSamples[c - 1] = spc;
    }

    var chunks = [], si = 0;
    for (var ch = 0; ch < chunkCount && si < sizeCount; ch++) {
      var cnt = chunkSamples[ch];
      if (!cnt) continue;
      cnt = Math.min(cnt, sizeCount - si);
      var off = stco ? u32(u8, stco.body + 8 + ch * 4) : u64(u8, co64.body + 8 + ch * 8);
      var bytes = 0;
      for (var q = 0; q < cnt; q++) bytes += sizeAt(si + q);
      if (off > 0 && bytes > 0) chunks.push({ offset: off, first: si, count: cnt, bytes: bytes });
      si += cnt;
    }
    if (!chunks.length) return null;

    // 시간표(stts)
    var sttsN = u32(u8, stts.body + 4);
    var table = [];
    for (var s = 0; s < sttsN && s < 256; s++) {
      table.push({ count: u32(u8, stts.body + 8 + s * 8), delta: u32(u8, stts.body + 12 + s * 8) });
    }
    if (!table.length) table.push({ count: sizeCount, delta: 1024 });

    return {
      codec: codec,
      asc: asc,
      channels: channels,
      sampleRate: rate,
      timescale: mdTs,
      totalSamples: sizeCount,
      chunks: chunks,
      stts: table,
      sizeAt: sizeAt
    };
  }

  // moov 전체를 읽어(보통 수백 KB) 길이와 오디오 표를 뽑는다
  async function probeIso(file) {
    var m = await findMoov(file);
    if (!m) return null;
    var u8 = await readBytes(file, m.start, m.end);
    var top = boxesIn(u8, 0, u8.length);
    var moov = pickBox(top, 'moov') || { body: 8, end: u8.length };
    var info = { duration: moovDuration(u8, moov), audio: null };
    var kids = boxesIn(u8, moov.body, moov.end);
    for (var i = 0; i < kids.length; i++) {
      if (kids[i].type !== 'trak') continue;
      var trak = kids[i];
      var mdia = pickBox(boxesIn(u8, trak.body, trak.end), 'mdia');
      if (!mdia) continue;
      var mk = boxesIn(u8, mdia.body, mdia.end);
      var hdlr = pickBox(mk, 'hdlr');
      if (!hdlr || hdlr.body + 12 > hdlr.end) continue;
      if (fourcc(u8, hdlr.body + 8) !== 'soun') continue;
      var mdhd = pickBox(mk, 'mdhd');
      var minf = pickBox(mk, 'minf');
      if (!mdhd || !minf) continue;
      var stbl = pickBox(boxesIn(u8, minf.body, minf.end), 'stbl');
      if (!stbl) continue;
      try {
        info.audio = parseStbl(u8, stbl, mdhd);
      } catch (e) {
        info.audio = null;
      }
      if (info.audio) {
        if (!info.duration) info.duration = trackSeconds(info.audio);
        return info;
      }
    }
    return info;
  }

  /* 오디오 청크를 '읽기 조각'으로 묶는다.
   *  - 조각 수 ≤ MAX_READS,  조각 크기 ≤ PIECE_MAX
   *  - 청크 경계에서만 자르므로 샘플 하나가 두 조각에 걸치지 않는다 */
  function planReads(chunks, fileSize) {
    var out = [];
    var n = chunks.length;
    if (!n || !fileSize) return out;

    // 작은 파일은 통째로 한 번에
    if (fileSize <= SMALL_FILE) {
      var all = [];
      for (var i0 = 0; i0 < n; i0++) all.push(i0);
      out.push({ start: 0, end: fileSize, chunks: all });
      return out;
    }

    // 1) 서로 붙어 있는 청크는 먼저 하나로
    var groups = [];
    for (var i = 0; i < n; i++) {
      var c = chunks[i];
      var cEnd = c.offset + c.bytes;
      var last = groups[groups.length - 1];
      if (last && c.offset <= last.end) {
        if (cEnd > last.end) last.end = cEnd;
        last.chunks.push(i);
      } else {
        groups.push({ start: c.offset, end: cEnd, chunks: [i] });
      }
    }

    // 2) 조각이 너무 많으면 작은 간격(그 사이 영상 데이터)부터 차례로 합친다.
    //    작은 것부터 합쳐야 읽는 양이 가장 적다.
    var over = groups.length - MAX_READS;
    if (over > 0) {
      var gaps = [];
      for (var g = 1; g < groups.length; g++) gaps.push({ at: g, gap: groups[g].start - groups[g - 1].end });
      gaps.sort(function (a, b) { return a.gap - b.gap; });
      var limit = gaps[Math.min(over, gaps.length) - 1].gap;
      var merged = [];
      for (var g2 = 0; g2 < groups.length; g2++) {
        var cur = groups[g2];
        var prev = merged[merged.length - 1];
        if (prev && cur.start - prev.end <= limit) {
          if (cur.end > prev.end) prev.end = cur.end;
          for (var q = 0; q < cur.chunks.length; q++) prev.chunks.push(cur.chunks[q]);
        } else {
          merged.push(cur);
        }
      }
      groups = merged;
    }

    // 3) 한 조각이 너무 크면 청크 경계에서 다시 자른다 (메모리 상한)
    var total = 0;
    for (var t = 0; t < groups.length; t++) total += groups[t].end - groups[t].start;
    var piece = Math.max(PIECE_MIN, Math.min(PIECE_MAX, Math.ceil(total / MAX_READS)));

    for (var gi = 0; gi < groups.length; gi++) {
      var grp = groups[gi];
      var pk = null;
      for (var ci = 0; ci < grp.chunks.length; ci++) {
        var id = grp.chunks[ci];
        var ch = chunks[id];
        var chEnd = ch.offset + ch.bytes;
        if (!pk) {
          pk = { start: ch.offset, end: chEnd, chunks: [id] };
        } else if (chEnd - pk.start <= piece) {
          if (ch.offset < pk.start) pk.start = ch.offset;
          if (chEnd > pk.end) pk.end = chEnd;
          pk.chunks.push(id);
        } else {
          out.push(pk);
          pk = { start: ch.offset, end: chEnd, chunks: [id] };
        }
      }
      if (pk) out.push(pk);
    }

    // 파일 끝을 넘지 않게
    for (var oi = 0; oi < out.length; oi++) {
      if (out[oi].start > fileSize) out[oi].start = fileSize;
      if (out[oi].end > fileSize) out[oi].end = fileSize;
    }
    return out;
  }

  function drainDecoder(dec, low) {
    return new Promise(function (res) {
      (function poll() {
        if (dec.decodeQueueSize <= low) { res(); return; }
        setTimeout(poll, 1);
      })();
    });
  }

  function linearResample(src, from, to) {
    var outLen = Math.max(1, Math.round(src.length * to / from));
    var out = new Float32Array(outLen);
    var step = from / to;
    for (var i = 0; i < outLen; i++) {
      var x = i * step;
      var i0 = x | 0;
      var frac = x - i0;
      var a = src[i0] || 0;
      var b = src[i0 + 1] !== undefined ? src[i0 + 1] : a;
      out[i] = a + (b - a) * frac;
    }
    return out;
  }

  function pcmBuffer(channels, rate) {
    var len = channels[0] ? channels[0].length : 0;
    for (var c = 0; c < channels.length; c++) {
      if (channels[c].length !== len) {
        var fix = new Float32Array(len);
        fix.set(channels[c].subarray(0, Math.min(channels[c].length, len)));
        channels[c] = fix;
      }
    }
    return {
      numberOfChannels: channels.length,
      sampleRate: rate,
      length: len,
      duration: len / rate,
      getChannelData: function (i) { return channels[i]; }
    };
  }

  // 오디오 샘플 바이트만 읽어 AudioDecoder로 디코딩
  async function decodeFast(file, audio, my, onProgress) {
    var Ctor = window.AudioDecoder;
    if (!Ctor) throw new Error('AudioDecoder 없음');

    var rate = Math.round(audio.sampleRate) || 44100;
    var init = { codec: audio.codec, sampleRate: rate, numberOfChannels: audio.channels > 1 ? 2 : 1 };
    if (audio.asc && audio.asc.length && audio.codec !== 'mp3') init.description = audio.asc.slice(0);

    var sup = null;
    try { sup = await Ctor.isConfigSupported(init); } catch (e) { sup = null; }
    if (!sup || !sup.supported) throw new Error('미지원 코덱 ' + init.codec);

    var failure = null;
    var outRate = rate;
    var chans = null;              // 디코딩 결과를 바로 담는 채널 버퍼 (중간 배열을 쌓지 않는다)
    var filled = 0;

    // 전체 길이를 미리 계산해 한 번만 잡아 둔다 (stts 합 × 샘플레이트)
    var durUnits = 0;
    for (var su = 0; su < audio.stts.length; su++) durUnits += audio.stts[su].count * audio.stts[su].delta;
    var estFrames = Math.min(Math.ceil(durUnits / audio.timescale * rate) + 4096, rate * 60 * 60 * 2);

    function growTo(n) {
      if (!chans) return;
      var cap = Math.max(n, Math.ceil(chans[0].length * 1.5));
      for (var gc = 0; gc < chans.length; gc++) {
        var bigger = new Float32Array(cap);
        bigger.set(chans[gc].subarray(0, filled));
        chans[gc] = bigger;
      }
    }

    function onChunk(ad) {
      try {
        var f = ad.numberOfFrames, nch = ad.numberOfChannels;
        if (!f || !nch) return;
        if (!chans) {
          chans = [];
          for (var c0 = 0; c0 < nch; c0++) chans.push(new Float32Array(Math.max(Math.min(estFrames, rate * 300), f)));
        }
        if (filled + f > chans[0].length) growTo(filled + f);
        for (var c = 0; c < nch; c++) {
          var dest = chans[c] ? chans[c].subarray(filled, filled + f) : null;
          if (!dest) continue;
          try { ad.copyTo(dest, { planeIndex: c, format: 'f32-planar' }); }
          catch (e1) { ad.copyTo(dest, { planeIndex: c }); }
        }
        if (ad.sampleRate) outRate = ad.sampleRate;
        filled += f;
      } catch (e2) {
        failure = 'output: ' + ((e2 && e2.message) || 'error');
      } finally {
        try { ad.close(); } catch (e3) {}
      }
    }

    var dec = new Ctor({
      output: onChunk,
      error: function (e) { failure = 'decoder: ' + ((e && e.message) || 'error'); }
    });
    dec.configure(init);

    var sizes = audio.sizeAt;
    var chunks = audio.chunks;
    var stts = audio.stts;
    var tsIdx = 0, tsLeft = stts[0].count, tUnits = 0;
    var si = 0, painted = 0;
    var total = audio.totalSamples || 1;

    // 오디오 바이트를 몇십 번의 넓은 구간으로 묶어 읽는다 (content:// IPC 절약)
    var plan = planReads(chunks, file.size);
    var planBytes = 0;
    for (var pi0 = 0; pi0 < plan.length; pi0++) planBytes += plan[pi0].end - plan[pi0].start;
    var avgPiece = planBytes / Math.max(1, plan.length);
    // 동시에 미리 읽어 둘 조각 수 (한 조각이 크면 적게 — 메모리 30MB 남짓으로 묶는다)
    var AHEAD = Math.max(2, Math.min(4, Math.floor((30 << 20) / Math.max(PIECE_MIN, avgPiece))));
    var readCount = 0;

    function readPiece(p) {
      readCount++;
      return readBytes(file, p.start, p.end);
    }

    function decodePiece(u, data) {
      for (var qi = 0; qi < u.chunks.length; qi++) {
        var ch = chunks[u.chunks[qi]];
        var pos = ch.offset - u.start;
        for (var k = 0; k < ch.count; k++) {
          var sz = sizes(si);
          if (!sz || pos + sz > data.length) throw new Error('샘플 위치 오류');
          var delta = tsLeft > 0 ? stts[tsIdx].delta : 1024;
          dec.decode(new EncodedAudioChunk({
            type: 'key',
            timestamp: Math.round(tUnits * 1e6 / audio.timescale),
            duration: Math.round(delta * 1e6 / audio.timescale),
            data: data.subarray(pos, pos + sz)
          }));
          pos += sz;
          si++;
          tUnits += delta;
          if (--tsLeft === 0 && tsIdx + 1 < stts.length) { tsIdx++; tsLeft = stts[tsIdx].count; }
        }
      }
    }

    // 읽기는 AHEAD개까지 미리 요청해 기다리는 시간을 겹치고, 디코딩은 순서대로
    var queue = [];
    var nextPiece = 0;
    function fill() {
      while (queue.length < AHEAD && nextPiece < plan.length) {
        queue.push(readPiece(plan[nextPiece++]));
      }
    }

    try {
      fill();
      for (var pi = 0; pi < plan.length; pi++) {
        if (my !== token) throw cancelled();
        var pending = queue.shift();
        var data = await pending;
        if (my !== token) throw cancelled();
        fill();                                   // 다음 조각을 미리 요청

        decodePiece(plan[pi], data);
        data = null;                              // 다 쓴 조각은 바로 버린다
        if (dec.decodeQueueSize > 64) await drainDecoder(dec, 32);
        else await tick();

        if (performance.now() - painted > 70) {
          painted = performance.now();
          onProgress(si / total);
        }
      }

      // 남은 디코딩을 모두 내보낸다.
      // 크롬은 대기 중인 입력이 많으면 flush()가 마지막 출력 콜백보다 먼저 끝나기도 해서,
      // 소리 길이가 더 안 늘어날 때까지(최대 1.2초) 조금 더 기다린다.
      await dec.flush();
      var seenFilled = -1, quiet = 0;
      for (var wq = 0; wq < 60 && quiet < 3; wq++) {
        if (filled === seenFilled && dec.decodeQueueSize === 0) quiet++;
        else { quiet = 0; seenFilled = filled; }
        await sleep(20);
      }
    } finally {
      try { dec.close(); } catch (e4) {}
    }

    if (window.console && console.info) {
      console.info('mp4mp3: 읽기 ' + readCount + '회 · ' + (planBytes / 1048576).toFixed(1) + 'MB · 디코딩 ' +
        (filled / (outRate || rate)).toFixed(1) + '초 · 샘플 ' + si + '/' + total + ' · 조각 ' +
        plan.length + ' · 앞읽기 ' + AHEAD);
    }
    if (my !== token) throw cancelled();
    if (failure) throw new Error(failure);
    if (!filled || !chans) throw new Error('디코딩된 소리 없음');

    // 남은 자리 잘라 내고 그대로 PCM 버퍼로
    for (var tr = 0; tr < chans.length; tr++) chans[tr] = chans[tr].subarray(0, filled);

    // LAME이 다루지 못하는 샘플레이트(96k/88.2k/64k/7.35k)만 선형 보간으로 맞춘다
    var out = outRate || rate;
    if (LAME_RATES.indexOf(out) < 0) {
      var target = out > 48000 ? 48000 : (out < 8000 ? 8000 : 44100);
      for (var c4 = 0; c4 < chans.length; c4++) chans[c4] = linearResample(chans[c4], out, target);
      out = target;
    }

    onProgress(1);
    return pcmBuffer(chans, out);
  }

  /* ---------------- 디코딩(폴백) ---------------- */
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
    // MP4/MOV는 moov만 읽어 길이를 바로 알 수 있어 video 메타데이터 대기를 건너뛴다
    var iso = null;
    if (isoLike(file)) {
      try {
        iso = await probeIso(file);
      } catch (e) {
        iso = null;
        if (window.console && console.info) console.info('mp4mp3: moov 확인 실패 —', e && e.message);
      }
      if (my !== token) return;
      if (window.console && console.info) {
        console.info('mp4mp3: moov ' + (iso ? '찾음' : '없음') +
          ' · 오디오 표 ' + (iso && iso.audio ? '찾음(샘플 ' + iso.audio.totalSamples + ')' : '없음') +
          ' · 길이 ' + (iso && iso.duration ? Math.round(iso.duration) + '초' : '모름'));
      }
    }

    var guessed = (iso && iso.duration) || await readDuration(file);
    if (my !== token) return;
    if (guessed && guessed > MAX_SECONDS + 1) {
      stopElapsed(); progressOff();
      setStatus('⏰', '영상이 너무 길어요', '60분까지 할 수 있어요', 'error');
      setBusy(false);
      return;
    }

    var buf = null;

    // 0차(빠른 길): 영상 데이터는 건너뛰고 오디오 샘플만 읽어 디코딩
    if (iso && iso.audio && window.AudioDecoder) {
      setStatus('⏳', '영상 확인 중이에요…', '영상은 건너뛰고 소리만 읽고 있어요');
      progressSet(0, '0%');
      try {
        buf = await decodeFast(file, iso.audio, my, function (r) { progressSet(r); });
        if (window.console && console.info) console.info('mp4mp3: 빠른 길로 소리를 읽었어요');
      } catch (e) {
        if (e && e.cancelled) return;
        if (window.console && console.info) console.info('mp4mp3: 빠른 길 실패 → 기본 방식', e && e.message);
        buf = null;
      }
      if (my !== token) return;
    }

    // 1차/2차(폴백): 파일을 한 번만 읽어 두 컨텍스트로 시도
    if (!buf) {
      var raw = null;
      try { raw = await file.arrayBuffer(); } catch (e) { raw = null; }
      if (my !== token) return;

      if (raw) {
        try {
          job.ctx = makeCtx(44100);
          buf = await decodeWith(job.ctx, raw);
        } catch (e) {
          if (job.ctx) { try { job.ctx.close(); } catch (e2) {} job.ctx = null; }
        }
      }

      if (my !== token) return;

      // 2차: 기본 샘플레이트 컨텍스트로 한 번 더 (배열이 아직 살아 있을 때만)
      if (!buf && raw && raw.byteLength > 0) {
        try {
          job.ctx = makeCtx(0);
          buf = await decodeWith(job.ctx, raw);
        } catch (e) {
          if (job.ctx) { try { job.ctx.close(); } catch (e2) {} job.ctx = null; }
        }
      }
      raw = null;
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

      // 단계 통합: 여기서 사람 손을 기다리지 않고 바로 내 파일에 저장한 뒤 완료 화면으로 넘어간다
      setStatus('💾', '내파일에 저장하는 중이에요…', job.name, 'ok');
      setBusy(false);
      await tick();                     // '저장하는 중' 글자가 먼저 보이게
      if (my !== token) return;
      var saved = saveToDevice();
      await sleep(200);                 // 브라우저 저장 창이 뜰 틈을 준다
      if (my !== token) return;
      showComplete(saved);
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

  // 완성된 소리 파일을 내 파일(다운로드)에 저장한다
  function saveToDevice() {
    if (!job.blob) return false;
    try { download(job.name, job.blob); return true; }
    catch (e) { if (window.console && console.error) console.error(e); return false; }
  }

  /* ---------------- 완료 화면 ---------------- */
  var toastTimer = null;

  function showToast(msg) {
    if (!els.fileToast) return;
    els.fileToast.textContent = msg;
    els.fileToast.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { els.fileToast.hidden = true; toastTimer = null; }, 2600);
  }

  function hideToast() {
    if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
    if (els.fileToast) els.fileToast.hidden = true;
  }

  function showComplete(saved) {
    els.completeAudio.src = job.url || '';
    if (saved === false) {
      els.completeNote.textContent = '자동 저장이 안 됐어요';
      els.btnRetrySave.hidden = false;
    } else {
      els.completeNote.textContent = job.kind === 'wav' ? 'WAV 파일로 저장했어요' : 'MP3 파일로 저장했어요';
      els.btnRetrySave.hidden = true;
    }
    els.completeNote.hidden = false;
    els.shareHint.hidden = true;
    els.shareHint.textContent = '';
    hideToast();
    els.viewComplete.hidden = false;
    document.body.classList.add('is-complete');
    window.scrollTo(0, 0);
  }

  function hideComplete() {
    els.viewComplete.hidden = true;
    document.body.classList.remove('is-complete');
    hideToast();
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

  // 자동 저장이 브라우저에 막혔을 때만 보이는 작은 '다시 저장' (평상시에는 숨김)
  els.btnRetrySave.addEventListener('click', function () {
    if (saveToDevice()) {
      els.btnRetrySave.hidden = true;
      els.completeNote.textContent = job.kind === 'wav' ? 'WAV 파일로 저장했어요' : 'MP3 파일로 저장했어요';
      showToast('내파일에 저장했어요');
    } else {
      showToast('저장하지 못했어요 — 다시 해 주세요');
    }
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
