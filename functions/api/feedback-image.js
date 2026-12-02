// 反馈图片上传
// ---------------------------------------------------------------------------
// 反馈里的「背面条码照片 / 错误数据截图」以前只能走腾讯问卷的附件，站内表单
// 传的是本地临时路径，作者根本打不开。这里给一条真出路：
//
//   POST /api/feedback-image   multipart/form-data: file=@xxx.jpg
//   -> { success: true, url, path }
//
// 存到反馈仓库的 feedback-images/ 目录，放在独立分支 feedback-images（不是 master），
// 避免每传一张图就触发一次 CF Pages 构建。仓库是 public，raw 直链可以直接看。

import { clientInfo, isBlocked } from './_lib/abuseGuard.js';

const REPO = { owner: 'awadwd', repo: 'arknights-authorization-data-editor' };
const BASE_BRANCH = 'master';
// 图片单独一条分支：master 上每次 commit 都会触发 Pages 部署，传图不该带这个副作用
const IMAGE_BRANCH = 'feedback-images';
const MAX_BYTES = 3 * 1024 * 1024;

function cors() {
  return {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Cache-Control': 'no-store',
  };
}

function json(data, status) {
  return new Response(JSON.stringify(data), { status: status || 200, headers: cors() });
}

// 不信任 content-type / 文件名，只认文件头
function extOf(buf) {
  if (buf.length < 12) return '';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'gif';
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
      buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return 'webp';
  return '';
}

function toBase64(u8) {
  let s = '';
  const chunk = 0x8000;
  for (let i = 0; i < u8.length; i += chunk) {
    s += String.fromCharCode.apply(null, u8.subarray(i, i + chunk));
  }
  return btoa(s);
}

function gh(token, path, init) {
  return fetch(`https://api.github.com/repos/${REPO.owner}/${REPO.repo}/${path}`, Object.assign({
    headers: {
      Authorization: 'Bearer ' + token,
      'User-Agent': 'Arknights-Tool',
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
    },
  }, init || {}));
}

// 图片分支不存在就先从 master 拉一条；已存在（422）当成功
async function ensureBranch(token) {
  const ref = await gh(token, `git/ref/heads/${IMAGE_BRANCH}`);
  if (ref.ok) return true;
  if (ref.status !== 404) {
    const t = await ref.text();
    throw new Error('读取图片分支失败: ' + ref.status + ' ' + t.slice(0, 120));
  }
  const base = await gh(token, `git/ref/heads/${BASE_BRANCH}`);
  if (!base.ok) throw new Error('读取 master 分支失败: ' + base.status);
  const sha = (await base.json()).object.sha;
  const created = await gh(token, 'git/refs', {
    method: 'POST',
    body: JSON.stringify({ ref: 'refs/heads/' + IMAGE_BRANCH, sha: sha }),
  });
  if (!created.ok && created.status !== 422) {
    const t = await created.text();
    throw new Error('创建图片分支失败: ' + created.status + ' ' + t.slice(0, 120));
  }
  return true;
}

export async function onRequestPost(context) {
  const { request, env } = context;
  try {
    const token = String(env.GITHUB_TOKEN || '').trim();
    if (!token) return json({ success: false, error: '服务器配置错误：缺少 GitHub Token' }, 500);

    // 与文本反馈共用同一份封禁名单，被拉黑的人传图也拦
    let client = null;
    try {
      client = await clientInfo(request);
    } catch (e) {}
    if (client && client.ipHash) {
      const blocked = await isBlocked(env, client.ipHash);
      if (blocked) {
        return json({ success: false, error: '该来源已被限制提交（' + (blocked.reason || '异常提交') + '）' }, 403);
      }
    }

    const ct = String(request.headers.get('content-type') || '');
    if (ct.indexOf('multipart/form-data') === -1) {
      return json({ success: false, error: '请用 multipart/form-data 上传' }, 400);
    }

    let form;
    try {
      form = await request.formData();
    } catch (e) {
      return json({ success: false, error: '表单解析失败' }, 400);
    }
    const file = form.get('file');
    if (!file || typeof file === 'string') {
      return json({ success: false, error: '没有收到图片' }, 400);
    }
    const buf = new Uint8Array(await file.arrayBuffer());
    if (!buf.length) return json({ success: false, error: '图片是空的' }, 400);
    if (buf.length > MAX_BYTES) {
      return json({ success: false, error: '图片太大（' + Math.round(buf.length / 1024) + 'KB），请压缩到 3MB 以内' }, 413);
    }
    const ext = extOf(buf);
    if (!ext) return json({ success: false, error: '只支持 JPG / PNG / WEBP / GIF 图片' }, 400);

    await ensureBranch(token);

    const now = new Date();
    const dir = 'feedback-images/' + now.getUTCFullYear() + String(now.getUTCMonth() + 1).padStart(2, '0');
    const name = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8) + '.' + ext;
    const path = dir + '/' + name;

    const put = await gh(token, 'contents/' + path.split('/').map(encodeURIComponent).join('/'), {
      method: 'PUT',
      body: JSON.stringify({
        message: '反馈图片: ' + name,
        content: toBase64(buf),
        branch: IMAGE_BRANCH,
      }),
    });
    if (!put.ok) {
      const t = await put.text();
      throw new Error('写入图片失败: ' + put.status + ' ' + t.slice(0, 160));
    }

    return json({
      success: true,
      url: `https://raw.githubusercontent.com/${REPO.owner}/${REPO.repo}/${IMAGE_BRANCH}/${path}`,
      path: path,
      size: buf.length,
    });
  } catch (e) {
    console.error('反馈图片上传失败:', e && e.message);
    return json({ success: false, error: (e && e.message) || '上传失败' }, 500);
  }
}

export async function onRequestOptions() {
  return new Response(null, { headers: cors() });
}
