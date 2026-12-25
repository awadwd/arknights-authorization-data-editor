// ==UserScript==
// @name         方舟通行证 · 微博主图/博文采集
// @namespace    https://github.com/awadwd/arknights-authorization-data-editor
// @version      1.0.0
// @description  采集 weibo.com/u/6441489862 的轮播主图、置顶/【上新】博文与一般博文（含最晚时间点），上传到服务端存档；客户端优先读服务端，超时/失败再回退直链。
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

  function toLarge(pic) {
    var raw = (pic && (pic.url || (pic.large && pic.large.url) || (pic.largest && pic.largest.url))) || '';
    if (raw) return raw.replace(/\/(thumb\d+|orj\d+|mw\d+|small|bmiddle|large)\//, '/large/');
    if (pic && pic.pid) return 'https://wx1.sinaimg.cn/large/' + pic.pid + '.jpg';
    return '';
  }

  function stripHtml(html) {
    var d = document.createElement('div');
    d.innerHTML = String(html || '');
    return (d.textContent || '').replace(/\u200b/g, '').trim();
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

  function collectCarousel() {
    return wxGet('/ajax/profile/getFocusPic?uid=' + UID).then(function (json) {
      var pics = (json && json.data && (json.data.pics || json.data.list)) || [];
      if (!Array.isArray(pics)) pics = [];
      return pics.slice(0, 10).map(function (pic, i) {
        var pid = pic.pid || pic.mid || ('idx' + i);
        return {
          id: 'wb-' + pid,
          imageUrl: toLarge(pic),
          linkUrl: PROFILE,
          title: pic.title || pic.name || ''
        };
      }).filter(function (x) { return !!x.imageUrl; });
    });
  }

  function mapStatus(st) {
    var text = st.text_raw || stripHtml(st.text || '');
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
      pics: pics.slice(0, 9),
      createdAt: Number.isNaN(created) ? 0 : created,
      isTop: st.isTop === 1 || st.isTop === true || st.mblogtype === 2,
      isNew: /【上新】|#上新#/.test(text),
      link: 'https://weibo.com/' + UID + '/' + (mblogid || mid)
    };
  }

  function collectPosts() {
    var all = [];
    function page(n) {
      return wxGet('/ajax/statuses/mymblog?uid=' + UID + '&page=' + n + '&feature=0').then(function (json) {
        var list = (json && json.data && json.data.list) || [];
        if (!Array.isArray(list) || !list.length) return;
        list.forEach(function (st) { all.push(mapStatus(st)); });
        if (n < 2 && list.length >= 10) return page(n + 1);
      });
    }
    return page(1).then(function () { return all; });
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

  var running = false;
  function run(manual) {
    if (running) return;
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
    Promise.all([collectCarousel().catch(function () { return []; }), collectPosts()]).then(function (arr) {
      var carousel = arr[0], posts = arr[1] || [];
      if (!carousel.length && !posts.length) throw new Error('没抓到数据（Cookie 可能失效，请重新登录微博）');
      return upload({ carousel: carousel, posts: posts }, getToken()).then(function (data) {
        var st = (data && data.stats) || {};
        var msg = '主图 ' + carousel.length + ' · 博文 ' + posts.length +
          ' · 新增主图 ' + (st.carouselAdded || 0) + ' / 博文 ' + (st.postsAdded || 0) +
          ' @ ' + t.toTimeString().slice(0, 8);
        ui(msg, true);
        if (manual) {
          try { GM_notification({ title: '微博采集成功', text: msg, timeout: 3000 }); } catch (e) {}
        }
        return data;
      });
    }).catch(function (err) {
      var msg = (err && err.message) || String(err);
      ui('失败：' + msg, false);
      console.warn('[weibo-collect]', err);
    }).then(function () { running = false; });
  }

  GM_registerMenuCommand('立即采集并上传', function () { run(true); });
  GM_registerMenuCommand('设置采集令牌', askToken);
  GM_registerMenuCommand('设置 API 地址', function () {
    var v = prompt('服务端地址（Cloudflare Pages 域名）', getApi());
    if (v !== null) GM_setValue(KEY_API, String(v).trim() || DEFAULT_API);
  });

  // 首次打开没有令牌时给个提示，但不打断浏览
  window.setTimeout(function () { run(false); }, 2500);
  window.setInterval(function () { run(false); }, INTERVAL_MS);
})();
