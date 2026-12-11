(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var TOKEN_KEY = 'pwa-deployer.token';
  var NAME_KEY = 'pwa-deployer.lastRepo';

  var zipInfo = null;       // GHDeploy.readZip 결과
  var zipFileName = '';
  var busy = false;

  /* ---------- 저장소(토큰) ---------- */
  function store(k, v) { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) { /* 저장 불가 환경 */ } }
  function load(k) { try { return localStorage.getItem(k) || ''; } catch (e) { return ''; } }

  function refreshTokenState() {
    var t = $('token').value.trim();
    var saved = load(TOKEN_KEY);
    $('tokenState').textContent = saved ? '이 기기에 토큰이 저장되어 있습니다.' : (t ? '입력됨 (배포 시 이 기기에 저장됩니다).' : '저장된 토큰이 없습니다.');
    updateGo();
  }

  $('token').value = load(TOKEN_KEY);
  $('toggleToken').addEventListener('click', function () {
    var el = $('token');
    var show = el.type === 'password';
    el.type = show ? 'text' : 'password';
    $('toggleToken').textContent = show ? '숨김' : '보기';
  });
  $('token').addEventListener('input', refreshTokenState);
  $('forget').addEventListener('click', function () {
    store(TOKEN_KEY, null);
    $('token').value = '';
    refreshTokenState();
  });

  /* ---------- zip 선택 ---------- */
  function fmtSize(n) {
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1048576).toFixed(1) + ' MB';
  }

  function addMsg(text, cls) {
    var p = document.createElement('p');
    p.className = 'msg ' + cls;
    p.textContent = text;
    $('zipMsgs').appendChild(p);
  }

  async function onZip(file) {
    zipInfo = null;
    $('zipMsgs').textContent = '';
    $('fileList').hidden = true;
    $('drop').classList.remove('has');
    if (!file) { $('dropText').textContent = '여기를 눌러 .zip 파일 선택'; updateGo(); return; }
    zipFileName = file.name;
    $('dropText').textContent = '읽는 중… ' + file.name;
    try {
      var buf = await file.arrayBuffer();
      zipInfo = await GHDeploy.readZip(window.JSZip, buf);
    } catch (e) {
      $('dropText').textContent = '여기를 눌러 .zip 파일 선택';
      addMsg('zip을 읽지 못했습니다: ' + (e && e.message ? e.message : e), 'err');
      updateGo();
      return;
    }
    var total = zipInfo.files.reduce(function (s, f) { return s + (f.size || 0); }, 0);
    $('drop').classList.add('has');
    $('dropText').textContent = file.name + ' · 파일 ' + zipInfo.files.length + '개' + (total ? ' · ' + fmtSize(total) : '');
    if (zipInfo.stripped) addMsg('최상위 폴더 "' + zipInfo.stripped.replace('/', '') + '"는 제외하고 그 안의 내용을 올립니다.', 'warn');
    zipInfo.warnings.forEach(function (w) { addMsg(w, 'warn'); });
    if (zipInfo.skipped.length) addMsg('제외된 항목 ' + zipInfo.skipped.length + '개 (node_modules, .git, __MACOSX, .DS_Store 등)', 'warn');

    var ul = $('fileUl'); ul.textContent = '';
    zipInfo.files.slice(0, 300).forEach(function (f) {
      var li = document.createElement('li'); li.textContent = f.path; ul.appendChild(li);
    });
    $('fileSummary').textContent = '올라갈 파일 목록 보기' + (zipInfo.files.length > 300 ? ' (처음 300개)' : '');
    $('fileList').hidden = false;

    if (!$('repo').value) {
      var guess = file.name.replace(/\.zip$/i, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
      if (guess && !GHDeploy.validateRepoName(guess)) $('repo').value = guess;
    }
    updateGo();
  }
  $('zip').addEventListener('change', function (e) { onZip(e.target.files && e.target.files[0]); });

  /* ---------- 입력 검증 ---------- */
  function checkRepo() {
    var v = $('repo').value.trim();
    var err = v ? GHDeploy.validateRepoName(v) : '';
    $('repoErr').hidden = !err;
    $('repoErr').textContent = err;
    return v && !err;
  }
  $('repo').addEventListener('input', function () { checkRepo(); updateGo(); });

  function updateGo() {
    var ok = !busy && zipInfo && $('token').value.trim() && $('repo').value.trim() && !GHDeploy.validateRepoName($('repo').value.trim());
    $('go').disabled = !ok;
  }

  /* ---------- 진행 표시 ---------- */
  var STEP_DEFS = [
    ['auth', 'GitHub 계정 확인'],
    ['repo', '저장소 준비'],
    ['commit', '파일 업로드 및 커밋'],
    ['pages', 'GitHub Pages 켜기'],
    ['build', '배포 완료 대기']
  ];

  function resetSteps() {
    var ol = $('steps'); ol.textContent = '';
    STEP_DEFS.forEach(function (d) {
      var li = document.createElement('li');
      li.id = 'step-' + d[0]; li.className = 'st-wait';
      var ico = document.createElement('span'); ico.className = 'ico'; ico.setAttribute('aria-hidden', 'true');
      var box = document.createElement('span');
      var name = document.createElement('span'); name.textContent = d[1];
      var det = document.createElement('span'); det.className = 'detail';
      box.appendChild(name); box.appendChild(det);
      li.appendChild(ico); li.appendChild(box);
      ol.appendChild(li);
    });
  }

  function setStep(id, state, detail) {
    var li = $('step-' + id); if (!li) return;
    li.className = 'st-' + state;
    li.querySelector('.detail').textContent = detail || '';
  }

  /* ---------- 배포 ---------- */
  $('go').addEventListener('click', async function () {
    if (busy || !zipInfo || !checkRepo()) return;
    var token = $('token').value.trim();
    var repoName = $('repo').value.trim();
    busy = true; updateGo();
    $('go').textContent = '배포 중…';
    $('progress').hidden = false;
    $('result').classList.remove('show');
    $('fatal').hidden = true;
    resetSteps();
    $('bar').hidden = true;
    $('progress').scrollIntoView({ behavior: 'smooth', block: 'nearest' });

    var lastStep = 'auth';
    try {
      var result = await GHDeploy.deploy({
        token: token,
        repoName: repoName,
        description: $('desc').value.trim(),
        files: zipInfo.files,
        overwrite: $('overwrite').checked,
        message: 'Deploy ' + (zipFileName || 'PWA') + ' via PWA 배포기',
        onStep: function (id, state, detail) { lastStep = id; setStep(id, state, detail); },
        onProgress: function (d, t) {
          var bar = $('bar'); bar.hidden = d >= t; bar.max = t; bar.value = d;
          setStep('commit', 'run', d + ' / ' + t + ' 파일 업로드');
        }
      });
      store(TOKEN_KEY, token); store(NAME_KEY, repoName);
      refreshTokenState();
      showResult(result);
    } catch (e) {
      setStep(lastStep, 'err', '');
      var f = $('fatal'); f.hidden = false;
      f.textContent = (e && e.message) ? e.message : String(e);
    } finally {
      busy = false;
      $('go').textContent = '저장소 만들고 배포하기';
      updateGo();
    }
  });

  function showResult(r) {
    var url = r.url || r.repoUrl;
    var a = $('siteUrl'); a.href = url; a.textContent = url;
    $('openSite').href = url;
    $('openSite').textContent = r.url ? '사이트 열기' : '저장소 열기';
    $('openRepo').href = r.repoUrl;
    $('result').classList.add('show');
    $('result').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    if (!r.url) {
      $('fatal').hidden = false;
      $('fatal').textContent = 'Pages를 자동으로 켜지 못했습니다. 저장소 Settings → Pages에서 브랜치 ' + r.branch + ' / (root)를 선택해 주세요.';
    }
  }

  $('copy').addEventListener('click', async function () {
    var url = $('siteUrl').textContent;
    try { await navigator.clipboard.writeText(url); $('copy').textContent = '복사됨'; }
    catch (e) { $('copy').textContent = '길게 눌러 복사'; }
    setTimeout(function () { $('copy').textContent = '주소 복사'; }, 1800);
  });

  $('again').addEventListener('click', function () {
    zipInfo = null; $('zip').value = ''; onZip(null);
    $('repo').value = ''; $('desc').value = ''; $('overwrite').checked = false;
    $('progress').hidden = true; $('result').classList.remove('show');
    updateGo(); window.scrollTo({ top: 0, behavior: 'smooth' });
  });

  /* ---------- PWA 설치 / 서비스 워커 ---------- */
  var deferred = null;
  window.addEventListener('beforeinstallprompt', function (e) {
    e.preventDefault(); deferred = e; $('install').style.display = 'block';
  });
  $('install').addEventListener('click', async function () {
    if (!deferred) return;
    deferred.prompt();
    try { await deferred.userChoice; } catch (e) { /* 무시 */ }
    deferred = null; $('install').style.display = 'none';
  });
  window.addEventListener('appinstalled', function () { $('install').style.display = 'none'; });

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('sw.js').catch(function () { /* 파일 열기(file://) 등에서는 무시 */ });
    });
  }


  /* ---------- 토큰 확인 ---------- */
  $('checkToken').addEventListener('click', async function () {
    var out = $('tokenCheck'), btn = $('checkToken'), t = $('token').value.trim();
    out.hidden = false; out.className = 'msg'; out.textContent = '확인 중…'; btn.disabled = true;
    try {
      var r = await GHDeploy.checkToken(t);
      store(TOKEN_KEY, t); refreshTokenState();
      var exp = r.expires ? ' · 만료 ' + r.expires.slice(0, 10) : '';
      if (r.kind === 'classic' && !r.hasRepo) {
        out.className = 'msg warn';
        out.textContent = r.login + ' 계정으로 확인됐지만 repo 권한이 없어요. 토큰을 새로 만들 때 repo를 체크하세요.' + exp;
      } else {
        out.className = 'msg ok';
        out.textContent = r.login + ' 계정으로 확인됨 · ' + (r.kind === 'classic' ? '권한: ' + r.scopes.join(', ') : 'Fine-grained 토큰(권한은 배포 중 확인)') + exp + ' · 이 기기에 저장했어요.';
      }
    } catch (e) {
      out.className = 'msg err'; out.textContent = e.message;
    } finally { btn.disabled = false; }
  });

  /* ---------- 사용설명서 ---------- */
  var GUIDE_KEY = 'pwa-deployer.guideSeen';
  var guide = $('guide');
  function openGuide(anchor) {
    if (guide.showModal) { if (!guide.open) guide.showModal(); } else guide.setAttribute('open', '');
    store(GUIDE_KEY, '1'); $('firstBanner').classList.remove('show');
    var target = anchor && document.getElementById(anchor);
    if (target) target.scrollIntoView(); else guide.querySelector('.g-body').scrollIntoView();
  }
  function closeGuide() { if (guide.close) guide.close(); else guide.removeAttribute('open'); }
  $('openGuide').addEventListener('click', function () { openGuide(); });
  $('bannerOpen').addEventListener('click', function () { openGuide(); });
  $('bannerClose').addEventListener('click', function () { store(GUIDE_KEY, '1'); $('firstBanner').classList.remove('show'); });
  $('guideFromToken').addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); openGuide('g-token'); });
  $('closeGuide').addEventListener('click', closeGuide);
  guide.addEventListener('click', function (e) { if (e.target === guide) closeGuide(); });
  guide.querySelectorAll('.toc a').forEach(function (a) {
    a.addEventListener('click', function (e) { e.preventDefault(); var el = document.getElementById(a.getAttribute('href').slice(1)); if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' }); });
  });
  if (!load(GUIDE_KEY) && !load(TOKEN_KEY)) $('firstBanner').classList.add('show');

  refreshTokenState();
})();
