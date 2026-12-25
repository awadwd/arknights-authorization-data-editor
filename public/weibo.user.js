// ==UserScript==
// @name         方舟通行证 · 微博主图/博文采集
// @namespace    https://github.com/awadwd/arknights-authorization-data-editor
// @version      1.2.3
// @description  采集 weibo.com/u/6441489862 的轮播主图、置顶/【上新】博文（含最晚时间点），上传到服务端存档；抓不到时可在菜单里手动点选页面元素添加。
// @author       awadwd
// @match        https://weibo.com/u/6441489862*
// @match        https://weibo.com/6441489862*
// @match        https://www.weibo.com/u/6441489862*
// @run-at       document-idle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @grant        GM_notification
// @connect      arknightsauthorizationseriesdata-editor.pages.dev
// @connect      *
// ==/UserScript==

(function () {
  'use strict';

  var UID = '6441489862';
  var PROFILE = 'https://weibo.com/u/' + UID;
  var DEFAULT_API = 'https://arknightsauthorizationseriesdata-editor.pages.dev';
  var KEY_API = 'wu_api_base';
  var KEY_TOKEN = 'wu_collect_token';
  var INTERVAL_MS = 5 * 60 * 1000;

  function getApi() { return (GM_getValue(KEY_API, DEFAULT_API) || DEFAULT_API).replace(/\/+$/, ''); }
  function getToken() { return GM_getValue(KEY_TOKEN, '') || ''; }

  function ui(text, ok) {
    var el = document.getElementById('wu-pill');
    if (!el) {
      el = document.createElement('div');
      el.id = 'wu-pill';
      el.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;max-width:300px;padding:8px 12px;border-radius:10px;font:12px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#fff;background:#18181b;box-shadow:0 4px 16px rgba(0,0,0,.25);cursor:pointer;opacity:.92;white-space:pre-wrap;';
      el.title = '点击立即采集并上传';
      el.addEventListener('click', function () { run(true); });
      document.body.appendChild(el);
    }
    el.style.background = ok === false ? '#b91c1c' : (ok === true ? '#15803d' : '#18181b');
    el.textContent = '微博采集 · ' + text;
  }

  function absUrl(u) {
    u = String(u || '').trim().replace(/\\\//g, '/');
    if (u.indexOf('//') === 0) u = 'https:' + u;
    return u;
  }

  /** 任一规格的 sinaimg 地址 → /large/ 原图；头像（tvax / crop）返回空 */
  function toLargeUrl(raw) {
    var u = absUrl(raw);
    if (!u) return '';
    if (!/^https?:\/\//i.test(u)) return '';
    if (!/(sinaimg\.cn|weibocdn\.com)/i.test(u)) return '';
    if (/(tvax|tva\d*\.sinaimg|crop\.|avatar|portrait)/i.test(u)) return '';
    return u.replace(/\/(thumb\d+|orj\d+|mw\d+|wap\d+|small|bmiddle|large|thumbnail)\//, '/large/');
  }

  function toLarge(pic) {
    if (!pic) return '';
    var raw = pic.url || (pic.large && pic.large.url) || (pic.largest && pic.largest.url) || pic.pic_url || (typeof pic === 'string' ? pic : '');
    if (raw) return toLargeUrl(raw);
    if (pic.pid) return 'https://wx1.sinaimg.cn/large/' + pic.pid + '.jpg';
    return '';
  }

  /** 清理纯文本：去零宽字符，删掉末尾误混进来的「…展开 / 展开全文 / 收起」按钮字样 */
  function cleanPlain(txt) {
    var t = String(txt || '').replace(/\r/g, '').replace(/\u200b/g, '');
    for (var k = 0; k < 4; k++) {
      var n = t.replace(/(?:…|\.{3}|\s|^)\s*(?:展开全文|展开|收起)$/, '').trim();
      if (n === t) break;
      t = n;
    }
    return t.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  function stripHtml(html) {
    var d = document.createElement('div');
    d.innerHTML = String(html || '');
    // 微博正文 HTML 里带「展开全文 / 展开 / 收起」操作链接，不清掉会混进正文变成「…展开收起」
    var ops = d.querySelectorAll('a, button, span');
    for (var i = ops.length - 1; i >= 0; i--) {
      var el = ops[i];
      var t = String(el.textContent || '').replace(/\u200b/g, '').trim();
      if (/^(?:展开全文|展开|收起|全文)$/.test(t) && el.parentNode) el.parentNode.removeChild(el);
    }
    return cleanPlain(d.textContent || '');
  }

  /**
   * 判断一条微博的正文是否被截断（长文）：
   * 列表接口 / 未带长文参数的详情接口，正文只给前 ~163 字并用一串 \u200b 占位，
   * 同时带 isLongText:true / textLength 明显大于实际文本。
   */
  function needLongText(st, text) {
    if (st) {
      var f = st.isLongText;
      if (f === true || f === 1 || f === '1' || f === 'true') return true;
      var rawTxt = String(st.text_raw || st.text || '');
      if (/\u200b{2,}/.test(rawTxt)) return true;
      var total = Number(st.textLength || st.longTextLength) || 0;
      var got = String(text || '').replace(/\s+/g, '').length;
      if (total > 0 && got + 12 < total) return true;
    }
    return /(?:\.\.\.|…)\s*$/.test(String(text || '').trim());
  }

  /**
   * 拉长文全文：微博长文正文截断在 ~163 字，需另请求长文接口（按长度择优，短的不覆盖原文）
   *   1) weibo.com /ajax/statuses/show?id=&isGetLongText=true → longText.content（或完整 text）
   *   2) m.weibo.cn /statuses/extend?id= → data.longTextContent
   */
  function fetchLongText(mid, mblogid, curText) {
    var cur = String(curText || '');
    function pick(html, plain) {
      var t = html ? cleanPlain(stripHtml(html)) : '';
      if (!t) t = cleanPlain(plain || '');
      return t.length > cur.length ? t : '';
    }
    function showOnce(id) {
      return fetch('/ajax/statuses/show?id=' + encodeURIComponent(id) + '&isGetLongText=true', {
        credentials: 'include',
        headers: { 'Accept': 'application/json, text/plain, */*', 'X-Requested-With': 'XMLHttpRequest' }
      }).then(function (r) { return r.ok ? r.json() : null; }).then(function (json) {
        var st = (json && json.data && (json.data.text || json.data.text_raw || json.data.longText)) ? json.data : json;
        if (!st) return '';
        var lt = st.longText;
        var html = '';
        if (typeof lt === 'string') html = lt;
        else if (lt && typeof lt === 'object') html = lt.content || lt.longTextContent || lt.text || '';
        return pick(html, st.text) || pick(st.text || '');
      }).catch(function () { return ''; });
    }
    function viaShow() {
      // 详情接口 mblogid / mid 两种 id 都认，先用 mblogid（与微博链接一致），拿不到再试 mid
      var ids = [];
      if (mblogid) ids.push(mblogid);
      if (mid && ids.indexOf(mid) === -1) ids.push(mid);
      if (!ids.length) return Promise.resolve('');
      var seq = function (i) {
        if (i >= ids.length) return Promise.resolve('');
        return showOnce(ids[i]).then(function (t) {
          if (t) return t;
          // 内容没变长也继续试下一个 id（可能 id 形态不对）
          return i + 1 < ids.length ? seq(i + 1) : '';
        });
      };
      return seq(0);
    }
    function viaExtend() {
      if (!mid) return Promise.resolve('');
      return fetch('https://m.weibo.cn/statuses/extend?id=' + encodeURIComponent(mid), {
        credentials: 'include',
        headers: { 'Accept': 'application/json, text/plain, */*', 'X-Requested-With': 'XMLHttpRequest' }
      }).then(function (r) { return r.ok ? r.json() : null; }).then(function (json) {
        var d = (json && json.data) || json || {};
        var html = '';
        if (typeof d.longTextContent === 'string') html = d.longTextContent;
        else if (d.longText && typeof d.longText === 'object') html = d.longText.content || d.longText.longTextContent || '';
        else if (typeof d.longText === 'string') html = d.longText;
        else if (typeof d.content === 'string') html = d.content;
        return pick(html, d.text_raw || '') || pick('', d.text || '');
      }).catch(function () { return ''; });
    }
    return Promise.all([viaShow(), viaExtend()]).then(function (arr) {
      var best = cur;
      arr.forEach(function (t) { if (t && t.length > best.length) best = t; });
      return best;
    });
  }

  /** 单条博文回查详情：补全全部配图（列表只给前 9 张）+ 把被截断的长文补成全文 */
  function loadFullPost(p) {
    var id = (p && (p.mid || p.mblogid)) || '';
    if (!id) return Promise.resolve(p);
    return wxGet('/ajax/statuses/show?id=' + encodeURIComponent(id)).then(function (json) {
      var st = (json && json.data && (json.data.id || json.data.mid || json.data.text)) ? json.data : json;
      var out = p;
      if (st && (st.text || st.text_raw || st.pic_infos || st.pics)) {
        var d = mapStatus(st);
        if (d && d.mid) {
          d.isTop = d.isTop || p.isTop;
          d.isNew = d.isNew || p.isNew;
          if (!d.mblogid) d.mblogid = p.mblogid || '';
          if (!d.createdAt) d.createdAt = p.createdAt || 0;
          if (!d.link || /\/$/.test(d.link)) d.link = p.link || d.link;
          out = d;
        }
      }
      // 置顶/上新/手动/消息引用都是少量博文：统一请求一次长文全文（有则取更长的那份）
      return fetchLongText(out.mid, out.mblogid, out.text).then(function (full) {
        if (full && full.length > String(out.text || '').length) {
          out.text = full;
          out.isNew = out.isNew || /【上新】|#上新#/.test(full);
        }
        return out;
      }).catch(function () { return out; });
    }).catch(function () { return p; });
  }

  function wxGet(url) {
    return fetch(url, {
      credentials: 'include',
      headers: { 'Accept': 'application/json, text/plain, */*', 'X-Requested-With': 'XMLHttpRequest' }
    }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    });
  }

  /** 从任意 JSON 文本中抓出轮播图候选（不依赖字段名：data.pics / data.list / 其它嵌套结构都能命中） */
  function scanTextPics(text) {
    var out = [], seen = {};
    var s = String(text || '').replace(/\\\//g, '/');
    var re = /(?:https?:)?\/\/[A-Za-z0-9_\-.]*(?:sinaimg\.cn|weibocdn\.com)\/[^\s"'\\)<>]+/g;
    var m;
    while ((m = re.exec(s))) {
      var big = toLargeUrl(m[0]);
      if (!big || seen[big]) continue;
      seen[big] = 1;
      out.push({ url: big, title: '' });
      if (out.length >= 12) break;
    }
    return out;
  }

  /** 兜底：直接从页面 DOM 的顶部轮播区域取图（img 与背景图都扫；轮播接口失效 / 字段变了也能拿到当前展示的主图） */
  function collectDomPics() {
    var out = [], seen = {};
    function add(u) {
      var big = toLargeUrl(u);
      if (!big || seen[big]) return;
      seen[big] = 1;
      out.push({ url: big, title: '' });
    }
    function bgOf(el) {
      try {
        var bg = getComputedStyle(el).backgroundImage || '';
        var m = bg.match(/url\(["']?(.*?)["']?\)/);
        return m ? m[1] : '';
      } catch (e) { return ''; }
    }
    try {
      var y = window.pageYOffset || document.documentElement.scrollTop || 0;
      var all = document.querySelectorAll('img');
      for (var i = 0; i < all.length; i++) {
        var el = all[i];
        var r = el.getBoundingClientRect();
        var top = r.top + y;
        if (r.width >= 260 && r.height >= 90 && top <= 760) {
          add(el.currentSrc || el.getAttribute('src') || el.getAttribute('data-src') || '');
          continue;
        }
        // 未当前展示的轮播项（隐藏）：祖先带轮播语义且在页面上部
        var p = el.parentElement, hint = '';
        for (var k = 0; k < 5 && p; k++, p = p.parentElement) {
          hint += ' ' + (typeof p.className === 'string' ? p.className : '');
        }
        if (/focus|banner|carousel|swiper|slide/i.test(hint)) {
          var pr = el.parentElement ? el.parentElement.getBoundingClientRect() : null;
          if (pr && pr.top + y <= 760) {
            add(el.getAttribute('data-src') || el.getAttribute('data-original') || el.getAttribute('src') || '');
          }
        }
      }
      // 背景图轮播（部分皮肤/新版个人页用 div background-image 渲染主图）
      var bgs = document.querySelectorAll('[style*="background-image"], [style*="background:"]');
      for (var j = 0; j < bgs.length && j < 400; j++) {
        var be = bgs[j];
        var br = be.getBoundingClientRect();
        if (br.width < 260 || br.height < 90 || br.top + y > 760) continue;
        add(bgOf(be));
      }
    } catch (e) { /* ignore */ }
    return out.slice(0, 12);
  }

  function picIdOf(url, i) {
    var m = String(url || '').match(/([A-Za-z0-9_\-]+)(?:\.(?:jpg|jpeg|png|gif|webp))?$/i);
    return 'wb-' + (m ? m[1] : ('idx' + i));
  }

  /**
   * 轮播主图采集。
   * 返回 { list:[{id,imageUrl,linkUrl,title}], debug:string }
   */
  function collectCarousel() {
    var endpoints = [
      '/ajax/profile/getFocusPic?uid=' + UID,
      '/ajax/profile/getFocusPic?uid=' + UID + '&aid=' + UID
    ];
    var notes = [];
    function tryEp(i) {
      if (i >= endpoints.length) return Promise.resolve({ raw: [], note: notes.join('; ') });
      return fetch(endpoints[i], {
        credentials: 'include',
        headers: { 'Accept': 'application/json, text/plain, */*', 'X-Requested-With': 'XMLHttpRequest' }
      }).then(function (r) {
        if (!r.ok) { notes.push('ep' + i + '=HTTP' + r.status); return tryEp(i + 1); }
        return r.text().then(function (txt) {
          // 只认 JSON（防止被跳到访客验证页时把页面杂图当主图）
          var t = String(txt || '').trim();
          if (t.charAt(0) !== '{' && t.charAt(0) !== '[') { notes.push('ep' + i + '=非JSON'); return tryEp(i + 1); }
          var pieces = scanTextPics(txt);
          notes.push('ep' + i + '=' + pieces.length);
          if (pieces.length) return { raw: pieces, note: notes.join('; ') };
          return tryEp(i + 1);
        });
      }).catch(function (e) {
        notes.push('ep' + i + '=' + ((e && e.message) || 'err'));
        return tryEp(i + 1);
      });
    }
    return tryEp(0).then(function (res) {
      var list = (res.raw || []).map(function (p, i) {
        return { id: picIdOf(p.url, i), imageUrl: p.url, linkUrl: PROFILE, title: p.title || '' };
      });
      if (list.length) return { list: list, debug: 'api(' + res.note + ')' };
      var dom = collectDomPics();
      list = dom.map(function (p, i) {
        return { id: picIdOf(p.url, i), imageUrl: p.url, linkUrl: PROFILE, title: '' };
      });
      return { list: list, debug: 'dom' + list.length + '(' + (res.note || '') + ')' };
    });
  }

  function mapStatus(st) {
    var rawText = st.text_raw ? cleanPlain(st.text_raw) : '';
    var htmlText = stripHtml(st.text || '');
    var text = htmlText.length > rawText.length ? htmlText : rawText;
    var pics = [];
    if (st.pic_infos && typeof st.pic_infos === 'object') {
      Object.keys(st.pic_infos).forEach(function (pid) {
        var info = st.pic_infos[pid];
        var u = (info && info.largest && info.largest.url) || (info && info.large && info.large.url) || '';
        if (!u) u = 'https://wx1.sinaimg.cn/large/' + pid + '.jpg';
        if (u && pics.indexOf(u) === -1) pics.push(u);
      });
    } else if (Array.isArray(st.pic_ids)) {
      st.pic_ids.forEach(function (pid) { pics.push('https://wx1.sinaimg.cn/large/' + pid + '.jpg'); });
    } else if (Array.isArray(st.pics)) {
      st.pics.forEach(function (p) { var u = (p && p.url) || ''; if (u) pics.push(u); });
    }
    var mid = String(st.mid || st.idstr || st.id || '');
    var mblogid = String(st.mblogid || '');
    var created = Date.parse(st.created_at || '');
    return {
      mid: mid,
      mblogid: mblogid,
      text: text,
      pics: pics,
      createdAt: Number.isNaN(created) ? 0 : created,
      isTop: st.isTop === 1 || st.isTop === true || st.mblogtype === 2,
      isNew: /【上新】|#上新#/.test(text),
      link: 'https://weibo.com/' + UID + '/' + (mblogid || mid)
    };
  }

  function isKeepStatus(st) {
    var text = st.text_raw || stripHtml(st.text || '');
    var top = st.isTop === 1 || st.isTop === true || st.mblogtype === 2 || st.isTop === '1';
    return top || /【上新】|#上新#/.test(text);
  }

  /**
   * 只采集「置顶 / 带【上新】字样」的博文，其它日常博文一律丢弃。
   * 返回 { list: 置顶/上新, raw: 本次扫描到的全部（用于回传首页消息链接指向的那条）, scanned }
   */
  function collectPosts() {
    var raw = [];
    var seen = {};
    var scanned = 0;
    var MAX_PAGES = 5;
    function page(n) {
      return wxGet('/ajax/statuses/mymblog?uid=' + UID + '&page=' + n + '&feature=0').then(function (json) {
        var list = (json && json.data && json.data.list) || [];
        if (!Array.isArray(list) || !list.length) return;
        scanned += list.length;
        list.forEach(function (st) {
          var p = mapStatus(st);
          if (!p.mid || seen[p.mid]) return;
          seen[p.mid] = 1;
          raw.push(p);
        });
        if (n < MAX_PAGES && list.length >= 10) return page(n + 1);
      });
    }
    return page(1).then(function () {
      var keep = raw.filter(function (p) {
        return p.isTop || p.isNew || /【上新】|#上新#/.test(p.text || '');
      });
      // 逐条回查详情：补全多图配图（列表只给前 9 张）+ 长文正文补全（列表截断在 ~163 字）
      return Promise.all(keep.map(function (p) {
        return loadFullPost(p);
      })).then(function (fresh) {
        var byMid = {};
        fresh.forEach(function (p) { byMid[p.mid] = p; });
        raw = raw.map(function (p) { return byMid[p.mid] || p; });
        return { list: fresh, raw: raw, scanned: scanned };
      });
    });
  }

  function askToken() {
    var v = prompt('粘贴采集令牌（后台 → 市价 → 千岛接入 → 采集令牌）', getToken());
    if (v !== null) {
      GM_setValue(KEY_TOKEN, String(v).trim());
      ui('已保存采集令牌，开始采集…');
    }
  }

  function upload(payload, token) {
    if (!token) { token = getToken(); }
    if (!token) {
      return Promise.reject(new Error('缺少采集令牌：点篡改猴图标 →「设置采集令牌」填入（后台「市价 → 千岛接入」里复制）'));
    }
    var api = getApi();
    return new Promise(function (resolve, reject) {
      GM_xmlhttpRequest({
        method: 'POST',
        url: api + '/api/weibo/ingest',
        headers: { 'Content-Type': 'application/json', 'X-Collect-Token': token },
        data: JSON.stringify(payload),
        timeout: 20000,
        onload: function (res) {
          var data = null;
          try { data = JSON.parse(res.responseText); } catch (e) {}
          if (res.status >= 200 && res.status < 300 && data && data.ok) resolve(data);
          else reject(new Error((data && (data.message || data.error)) || ('HTTP ' + res.status)));
        },
        onerror: function () { reject(new Error('网络错误')); },
        ontimeout: function () { reject(new Error('超时')); }
      });
    });
  }

  /**
   * 后台「首页消息」链接指向的那条博文（通常是普通博文，不在置顶/上新区）：
   * 从本次扫描的全量里找出来补传一次，客户端「看详情」才能跳到博文详情。
   */
  function syncWanted(data, rawList, sentList) {
    var wanted = (data && Array.isArray(data.wanted)) ? data.wanted : [];
    if (!wanted.length) return Promise.resolve(null);
    var sent = {};
    (sentList || []).forEach(function (p) { sent[p.mid] = 1; });
    var extra = (rawList || []).filter(function (p) {
      if (!p || sent[p.mid]) return false;
      return wanted.indexOf(p.mblogid) !== -1 || wanted.indexOf(p.mid) !== -1;
    });
    if (!extra.length) return Promise.resolve(null);
    return Promise.all(extra.map(function (p) { return loadFullPost(p); })).then(function (full) {
      return upload({ carousel: [], posts: full }, getToken()).then(function (d2) {
        return { list: full, data: d2 };
      });
    }).catch(function () { return null; });
  }

  var running = false;
  var lastDebug = '';
  function run(manual) {
    if (running) return;
    if (pickerOn) return;
    if (!getToken()) {
      if (manual) askToken();
      if (!getToken()) {
        ui('缺少采集令牌：点篡改猴图标 →「设置采集令牌」填入（后台「市价 → 千岛接入」里复制）', false);
        return;
      }
    }
    running = true;
    var t = new Date();
    ui((manual ? '手动采集中… ' : '自动采集中… ') + t.toTimeString().slice(0, 8));
    Promise.all([
      collectCarousel().catch(function (e) { return { list: [], debug: 'err:' + ((e && e.message) || e) }; }),
      collectPosts().catch(function () { return null; })
    ]).then(function (arr) {
      var car = arr[0] || { list: [], debug: '' };
      var carousel = car.list || [];
      lastDebug = car.debug || '';
      var pr = arr[1];
      if (!pr) throw new Error('博文接口失败（Cookie 可能失效，请重新登录微博）');
      var posts = pr.list || [];
      if (!carousel.length && !pr.scanned) throw new Error('没抓到数据（Cookie 可能失效，请重新登录微博）');
      return upload({ carousel: carousel, posts: posts }, getToken()).then(function (data) {
        return syncWanted(data, pr.raw, posts).then(function (extraRes) {
          var st = (data && data.stats) || {};
          var msg = '主图 ' + carousel.length + (lastDebug ? '[' + lastDebug + ']' : '') +
            ' · 置顶/上新 ' + posts.length + '/' + pr.scanned +
            (extraRes ? ' · 消息引用+1' : '') +
            ' · 新增主图 ' + (st.carouselAdded || 0) + ' / 博文 ' + (st.postsAdded || 0) +
            ' @ ' + t.toTimeString().slice(0, 8);
          ui(msg, true);
          if (manual) {
            try { GM_notification({ title: '微博采集成功', text: msg, timeout: 3000 }); } catch (e) {}
          }
          return data;
        });
      });
    }).catch(function (err) {
      var msg = (err && err.message) || String(err);
      ui('失败：' + msg, false);
      console.warn('[weibo-collect]', err);
    }).then(function () { running = false; });
  }

  // ===== 手动点选页面元素（主图 / 博文）=====
  var pickerOn = false;
  var hlEl = null;

  function ensureHl() {
    if (hlEl) return hlEl;
    hlEl = document.createElement('div');
    hlEl.id = 'wu-hl';
    hlEl.style.cssText = 'position:fixed;z-index:2147483646;pointer-events:none;display:none;box-sizing:border-box;border:2px solid #ef4444;background:rgba(239,68,68,.12);border-radius:4px;';
    document.body.appendChild(hlEl);
    return hlEl;
  }

  function findMidOf(el) {
    var cur = el;
    for (var k = 0; k < 10 && cur && cur.nodeType === 1; k++, cur = cur.parentElement) {
      var v = cur.getAttribute && (cur.getAttribute('mid') || cur.getAttribute('data-mid') || cur.getAttribute('mblogid'));
      if (v && /^[A-Za-z0-9]{6,}$/.test(String(v).trim())) return String(v).trim();
    }
    return '';
  }

  function findImageOf(el) {
    var cur = el;
    for (var k = 0; k < 4 && cur && cur.nodeType === 1; k++, cur = cur.parentElement) {
      if (cur.tagName === 'IMG') {
        var u = toLargeUrl(cur.currentSrc || cur.getAttribute('src') || cur.getAttribute('data-src') || '');
        if (u) return u;
      }
      try {
        var bg = getComputedStyle(cur).backgroundImage || '';
        var m = bg.match(/url\(["']?(.*?)["']?\)/);
        if (m && toLargeUrl(m[1])) return toLargeUrl(m[1]);
      } catch (e) {}
    }
    return '';
  }

  function pickElement(el) {
    var mid = findMidOf(el);
    if (mid) {
      return wxGet('/ajax/statuses/show?id=' + encodeURIComponent(mid)).then(function (json) {
        var st = (json && json.data && (json.data.id || json.data.mid || json.data.text)) ? json.data : json;
        if (!st || (!st.text && !st.text_raw && !st.pic_infos && !st.pics)) throw new Error('没拿到博文内容');
        var post = mapStatus(st);
        post.manual = true;
        return loadFullPost(post).then(function (full) {
          post = full;
          post.manual = true;
          return upload({ carousel: [], posts: [post] }, getToken());
        }).then(function () {
          return '已手动添加博文：' + String(post.text || '').replace(/\s+/g, ' ').slice(0, 22);
        });
      });
    }
    var img = findImageOf(el);
    if (img) {
      var item = { id: picIdOf(img, 0), imageUrl: img, linkUrl: PROFILE, title: '' };
      return upload({ carousel: [item], posts: [] }, getToken()).then(function () {
        return '已手动添加主图 1 张';
      });
    }
    return Promise.reject(new Error('这里没有可采集的主图 / 博文元素，换个位置点（直接点主图图片或博文卡片）'));
  }

  function onPickMove(e) {
    if (!pickerOn) return;
    var t = e.target;
    if (!t || t.nodeType !== 1 || (t.closest && t.closest('#wu-pill, #wu-hl'))) return;
    var box = ensureHl();
    var r = t.getBoundingClientRect();
    if (!r.width || !r.height) { box.style.display = 'none'; return; }
    box.style.display = 'block';
    box.style.left = r.left + 'px';
    box.style.top = r.top + 'px';
    box.style.width = r.width + 'px';
    box.style.height = r.height + 'px';
  }

  function onPickClick(e) {
    if (!pickerOn) return;
    var t = e.target;
    if (t && t.closest && t.closest('#wu-pill, #wu-hl')) return;
    e.preventDefault();
    e.stopPropagation();
    var box = ensureHl();
    box.style.display = 'none';
    ui('正在添加所选元素…');
    pickElement(t).then(function (msg) {
      ui(msg + ' @ ' + new Date().toTimeString().slice(0, 8), true);
    }).catch(function (err) {
      ui('手动添加失败：' + ((err && err.message) || err), false);
    });
  }

  function onPickKey(e) {
    if (e.key === 'Escape' || e.keyCode === 27) {
      e.preventDefault();
      stopPicker();
    }
  }

  function stopPicker() {
    if (!pickerOn) return;
    pickerOn = false;
    document.documentElement.style.cursor = '';
    document.removeEventListener('mousemove', onPickMove, true);
    document.removeEventListener('click', onPickClick, true);
    document.removeEventListener('keydown', onPickKey, true);
    if (hlEl) hlEl.style.display = 'none';
    ui('已退出手动点选');
  }

  function togglePicker() {
    if (pickerOn) { stopPicker(); return; }
    if (!getToken()) { askToken(); if (!getToken()) return; }
    pickerOn = true;
    document.documentElement.style.cursor = 'crosshair';
    ensureHl();
    document.addEventListener('mousemove', onPickMove, true);
    document.addEventListener('click', onPickClick, true);
    document.addEventListener('keydown', onPickKey, true);
    ui('手动点选：点主图图片或博文卡片即添加，Esc 退出');
  }

  /** 诊断：把主图采集每一步的返回写入剪贴板，方便回传排查 */
  function diagnose() {
    var lines = ['API=' + getApi(), 'shots=' + (typeof UID), 'href=' + location.href];
    function probe(url) {
      return fetch(url, {
        credentials: 'include',
        headers: { 'Accept': 'application/json, text/plain, */*', 'X-Requested-With': 'XMLHttpRequest' }
      }).then(function (r) {
        return r.text().then(function (t) {
          lines.push('--- ' + url + ' → HTTP ' + r.status + ' ct=' + (r.headers.get('content-type') || '') + ' len=' + t.length);
          lines.push('head: ' + String(t).slice(0, 260).replace(/\s+/g, ' '));
        });
      }).catch(function (e) { lines.push('--- ' + url + ' → ERR ' + ((e && e.message) || e)); });
    }
    probe('/ajax/profile/getFocusPic?uid=' + UID).then(function () {
      var dom = collectDomPics();
      lines.push('--- DOM 候选 ' + dom.length + '：' + dom.map(function (x) { return x.url; }).join(' , '));
      lines.push('--- lastDebug=' + lastDebug);
      var text = lines.join('\n');
      try { console.log('[weibo-collect diagnose]\n' + text); } catch (e) {}
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text);
      } catch (e) {}
      alert(text.slice(0, 1200));
    });
  }

  GM_registerMenuCommand('立即采集并上传', function () { run(true); });
  GM_registerMenuCommand('手动点选页面元素添加（主图/博文）', togglePicker);
  GM_registerMenuCommand('诊断主图采集（开发）', diagnose);
  GM_registerMenuCommand('设置采集令牌', askToken);
  GM_registerMenuCommand('设置 API 地址', function () {
    var v = prompt('服务端地址（Cloudflare Pages 域名）', getApi());
    if (v !== null) GM_setValue(KEY_API, String(v).trim() || DEFAULT_API);
  });

  // 首次打开没有令牌时给个提示，但不打断浏览
  window.setTimeout(function () { run(false); }, 2500);
  window.setInterval(function () { run(false); }, INTERVAL_MS);
})();
