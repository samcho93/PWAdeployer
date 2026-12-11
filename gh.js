/* gh.js - zip 읽기 + GitHub 저장소 생성/커밋/Pages 배포 로직 (UI와 분리, 테스트 가능) */
(function (root) {
  'use strict';

  var API = 'https://api.github.com';
  var IGNORE_RE = /(^|\/)(__MACOSX|\.DS_Store|Thumbs\.db|node_modules|\.git)(\/|$)/;
  var MAX_FILE = 95 * 1024 * 1024; // GitHub blob 한도(100MB)보다 약간 작게

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  /* ---------- zip 읽기 ---------- */
  // 반환: { files:[{path, entry, size}], stripped:'폴더/'|'' , skipped:[...], warnings:[...] }
  async function readZip(JSZipLib, data) {
    var zip = await JSZipLib.loadAsync(data);
    var list = [];
    var skipped = [];
    zip.forEach(function (rel, entry) {
      if (entry.dir) return;
      var p = rel.replace(/\\/g, '/');
      if (IGNORE_RE.test(p)) { skipped.push(p); return; }
      if (p.charAt(0) === '/' || p.split('/').indexOf('..') !== -1) { skipped.push(p); return; }
      list.push({ path: p, entry: entry });
    });
    if (!list.length) throw new Error('zip 안에 배포할 파일이 없습니다.');

    // 모든 파일이 하나의 최상위 폴더 안에 있으면 그 폴더를 벗겨낸다.
    var stripped = '';
    var firsts = {};
    var anyRoot = false;
    list.forEach(function (f) {
      var i = f.path.indexOf('/');
      if (i === -1) anyRoot = true; else firsts[f.path.slice(0, i)] = true;
    });
    var keys = Object.keys(firsts);
    if (!anyRoot && keys.length === 1) {
      stripped = keys[0] + '/';
      list.forEach(function (f) { f.path = f.path.slice(stripped.length); });
    }

    var warnings = [];
    var paths = list.map(function (f) { return f.path; });
    if (paths.indexOf('index.html') === -1) warnings.push('최상위에 index.html이 없습니다. Pages 첫 화면이 404가 될 수 있어요.');
    var hasManifest = paths.some(function (p) { return /(^|\/)(manifest\.json|manifest\.webmanifest)$/.test(p); });
    if (!hasManifest) warnings.push('manifest 파일이 없습니다. PWA로 설치되지 않을 수 있어요.');

    list.forEach(function (f) { f.size = (f.entry._data && f.entry._data.uncompressedSize) || 0; });
    var big = list.filter(function (f) { return f.size > MAX_FILE; });
    if (big.length) throw new Error('100MB에 가까운 파일이 있어 올릴 수 없습니다: ' + big[0].path);

    return { files: list, stripped: stripped, skipped: skipped, warnings: warnings };
  }

  /* ---------- GitHub API ---------- */
  function makeClient(token, fetchImpl) {
    var f = fetchImpl || root.fetch.bind(root);
    async function call(method, path, body, okStatuses) {
      var res = await f(API + path, {
        method: method,
        headers: Object.assign({
          'Authorization': 'Bearer ' + token,
          'Accept': 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28'
        }, body ? { 'Content-Type': 'application/json' } : {}),
        body: body ? JSON.stringify(body) : undefined
      });
      var text = await res.text();
      var json = null;
      try { json = text ? JSON.parse(text) : null; } catch (e) { /* 본문이 JSON이 아님 */ }
      var ok = res.ok || (okStatuses && okStatuses.indexOf(res.status) !== -1);
      if (!ok) {
        var msg = (json && json.message) || text || ('HTTP ' + res.status);
        if (res.status === 401) msg = '토큰이 올바르지 않거나 만료되었습니다. (' + msg + ')';
        else if (res.status === 403) msg = '권한이 부족하거나 요청 한도를 넘었습니다. (' + msg + ')';
        var err = new Error(msg);
        err.status = res.status;
        err.body = json;
        throw err;
      }
      return { status: res.status, json: json };
    }
    return { call: call };
  }

  // 토큰이 유효한지, 누구 계정인지, 어떤 권한인지 확인 (배포 전에 미리 점검용)
  async function checkToken(token, fetchImpl) {
    var f = fetchImpl || root.fetch.bind(root);
    token = (token || '').trim();
    if (!token) throw new Error('토큰을 입력하세요.');
    if (/\s/.test(token)) throw new Error('토큰에 공백이나 줄바꿈이 들어 있어요. 복사한 값만 붙여 넣어 주세요.');
    var res;
    try {
      res = await f(API + '/user', { headers: { 'Authorization': 'Bearer ' + token, 'Accept': 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' } });
    } catch (e) { throw new Error('GitHub에 연결하지 못했어요. 인터넷 연결을 확인해 주세요.'); }
    if (res.status === 401) throw new Error('토큰이 올바르지 않거나 만료되었습니다. 새로 발급해 주세요.');
    if (!res.ok) throw new Error('토큰을 확인하지 못했어요. (HTTP ' + res.status + ')');
    var json = await res.json();
    var h = res.headers.get('x-oauth-scopes');
    var scopes = h == null ? null : h.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    return {
      login: json.login,
      kind: scopes == null ? 'fine-grained' : 'classic',
      scopes: scopes,
      hasRepo: scopes == null ? null : (scopes.indexOf('repo') !== -1),
      expires: res.headers.get('github-authentication-token-expiration') || ''
    };
  }

  function validateRepoName(name) {
    if (!name) return '저장소 이름을 입력하세요.';
    if (name.length > 100) return '저장소 이름은 100자 이하여야 합니다.';
    if (!/^[A-Za-z0-9._-]+$/.test(name)) return '영문, 숫자, 하이픈(-), 밑줄(_), 마침표(.)만 쓸 수 있습니다.';
    if (name === '.' || name === '..') return '사용할 수 없는 이름입니다.';
    return '';
  }

  // 제한된 동시성으로 비동기 작업 실행
  async function pool(items, limit, worker) {
    var idx = 0, done = 0;
    var results = new Array(items.length);
    async function run() {
      while (true) {
        var i = idx++;
        if (i >= items.length) return;
        results[i] = await worker(items[i], i);
        done++;
      }
    }
    var runners = [];
    for (var k = 0; k < Math.min(limit, items.length); k++) runners.push(run());
    await Promise.all(runners);
    return results;
  }

  /*
   * deploy(opts)
   *  opts: { token, repoName, description, files:[{path, entry}], overwrite, message,
   *          onStep(id,state,detail), onProgress(done,total), fetchImpl, pollMs, pollTries }
   *  반환: { owner, repo, branch, url, repoUrl, pagesStatus }
   */
  async function deploy(opts) {
    var step = opts.onStep || function () {};
    var progress = opts.onProgress || function () {};
    var gh = makeClient(opts.token, opts.fetchImpl);
    var call = gh.call;
    var pollMs = opts.pollMs == null ? 5000 : opts.pollMs;
    var pollTries = opts.pollTries == null ? 30 : opts.pollTries;

    var nameErr = validateRepoName(opts.repoName);
    if (nameErr) throw new Error(nameErr);

    // 1) 사용자 확인
    step('auth', 'run');
    var me = (await call('GET', '/user')).json;
    var owner = me.login;
    step('auth', 'ok', owner);

    // 2) 저장소 확인/생성
    step('repo', 'run');
    var repo = opts.repoName;
    var repoInfo = null;
    var exists = false;
    try {
      repoInfo = (await call('GET', '/repos/' + owner + '/' + repo)).json;
      exists = true;
    } catch (e) {
      if (e.status !== 404) throw e;
    }
    var created = false;
    if (exists) {
      if (!opts.overwrite) {
        var ex = new Error('이미 같은 이름의 저장소가 있습니다. "기존 저장소 덮어쓰기"를 켜면 내용을 교체합니다.');
        ex.code = 'EXISTS';
        throw ex;
      }
      if (repoInfo.private) {
        // 무료 계정은 비공개 저장소에서 Pages를 쓸 수 없으므로 알려준다.
        step('repo', 'ok', '기존 저장소 사용 (비공개 저장소는 Pages가 안 될 수 있음)');
      } else {
        step('repo', 'ok', '기존 저장소 사용');
      }
    } else {
      repoInfo = (await call('POST', '/user/repos', {
        name: repo,
        description: opts.description || '',
        private: false,
        auto_init: true
      })).json;
      created = true;
      step('repo', 'ok', '공개 저장소 생성');
    }
    var branch = repoInfo.default_branch || 'main';

    // 3) 현재 브랜치 커밋 확인 (새 저장소는 준비될 때까지 잠깐 기다림)
    step('commit', 'run', '파일 업로드 준비');
    var headSha = null;
    for (var t = 0; t < 8; t++) {
      try {
        headSha = (await call('GET', '/repos/' + owner + '/' + repo + '/git/ref/heads/' + branch)).json.object.sha;
        break;
      } catch (e) {
        if (e.status !== 404 && e.status !== 409) throw e;
        await sleep(created ? 1000 : 300);
      }
    }
    if (!headSha) throw new Error('저장소의 기본 브랜치를 읽지 못했습니다. 잠시 후 다시 시도하세요.');

    // 4) blob 업로드
    var all = opts.files.slice();
    if (!all.some(function (x) { return x.path === '.nojekyll'; })) {
      all.push({ path: '.nojekyll', entry: null, empty: true });
    }
    var total = all.length, doneCount = 0;
    progress(0, total);
    var treeItems = await pool(all, 4, async function (file) {
      var b64 = file.empty ? '' : await file.entry.async('base64');
      var blob = (await call('POST', '/repos/' + owner + '/' + repo + '/git/blobs', {
        content: b64, encoding: 'base64'
      })).json;
      doneCount++;
      progress(doneCount, total);
      return { path: file.path, mode: '100644', type: 'blob', sha: blob.sha };
    });

    // 5) 트리 → 커밋 → 브랜치 이동 (base_tree 없이 만들어 zip 내용으로 통째로 교체)
    var tree = (await call('POST', '/repos/' + owner + '/' + repo + '/git/trees', { tree: treeItems })).json;
    var commit = (await call('POST', '/repos/' + owner + '/' + repo + '/git/commits', {
      message: opts.message || 'Deploy PWA',
      tree: tree.sha,
      parents: [headSha]
    })).json;
    await call('PATCH', '/repos/' + owner + '/' + repo + '/git/refs/heads/' + branch, { sha: commit.sha, force: false });
    step('commit', 'ok', total + '개 파일 커밋');

    // 6) Pages 활성화
    step('pages', 'run');
    var pagesNote = '';
    try {
      await call('POST', '/repos/' + owner + '/' + repo + '/pages', {
        build_type: 'legacy',
        source: { branch: branch, path: '/' }
      }, [409]);
      pagesNote = 'Pages 활성화';
    } catch (e) {
      if (e.status === 422 || e.status === 403) {
        step('pages', 'warn', 'Pages를 자동으로 켜지 못했습니다: ' + e.message);
        return {
          owner: owner, repo: repo, branch: branch,
          repoUrl: repoInfo.html_url, url: '', pagesStatus: 'not_enabled'
        };
      }
      throw e;
    }
    step('pages', 'ok', pagesNote);

    // 7) 사이트 주소 확인 + 빌드 대기
    step('build', 'run', '배포 대기 중');
    var siteUrl = '';
    var status = 'unknown';
    for (var n = 0; n < pollTries; n++) {
      if (!siteUrl) {
        try { siteUrl = (await call('GET', '/repos/' + owner + '/' + repo + '/pages')).json.html_url || ''; } catch (e) { /* 아직 준비 안 됨 */ }
      }
      try {
        var latest = (await call('GET', '/repos/' + owner + '/' + repo + '/pages/builds/latest')).json;
        status = latest.status;
        if (status === 'built') break;
        if (status === 'errored') {
          step('build', 'warn', '빌드 오류: ' + ((latest.error && latest.error.message) || '알 수 없음'));
          break;
        }
      } catch (e) {
        if (e.status !== 404) throw e;
      }
      step('build', 'run', '배포 대기 중 (' + (n + 1) + '/' + pollTries + ')');
      await sleep(pollMs);
    }
    if (!siteUrl) {
      siteUrl = (repo.toLowerCase() === (owner + '.github.io').toLowerCase())
        ? 'https://' + owner + '.github.io/'
        : 'https://' + owner + '.github.io/' + repo + '/';
    }
    if (status === 'built') step('build', 'ok', '배포 완료');
    else if (status !== 'errored') step('build', 'warn', '아직 배포 중일 수 있습니다. 1~2분 뒤 주소를 열어 보세요.');

    return {
      owner: owner, repo: repo, branch: branch,
      repoUrl: repoInfo.html_url, url: siteUrl, pagesStatus: status
    };
  }

  root.GHDeploy = { readZip: readZip, deploy: deploy, validateRepoName: validateRepoName, checkToken: checkToken };
  if (typeof module !== 'undefined' && module.exports) module.exports = root.GHDeploy;
})(typeof window !== 'undefined' ? window : globalThis);
