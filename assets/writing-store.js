/* MaliEase Write · 写作过程留痕数据层（版本 / 反馈）
 *
 * 职责（Task 1）：
 *   1) 定义版本与反馈的数据契约，字段对齐 spec FR-2 / FR-6。
 *   2) append-only 管理 journey.versions / journey.feedbacks，内容无变化不重复生成。
 *   3) 双写：先落 localStorage（maliang.journeys，与主应用同源），再异步同步后端；
 *      后端未就绪/失败时不阻塞本地保存，进入待同步队列。
 *   4) 向后兼容：旧 journey 无 versions/feedbacks 时自动补齐空数组，不改动任何原字段。
 *
 * 设计：纯函数（makeVersion / shouldDedupe / makeFeedback 等）与浏览器适配分离，
 *       纯函数可在 node 下直接 require 单测；浏览器侧挂到 window.writingStore。
 * 安全：本文件不持有、不读取任何密钥；仅调用同源 /api/compositions/*。
 */
(function () {
  'use strict';

  var JOURNEY_LS = 'maliang.journeys';
  var SYNC_QUEUE_LS = 'maliang.syncQueue';

  /* ---------- 纯工具 ---------- */
  function deepClone(o) {
    if (o === undefined) return undefined;
    return JSON.parse(JSON.stringify(o));
  }
  function nowIso() { return new Date().toISOString(); }
  function randId(prefix) {
    return prefix + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }
  var VERSION_TYPES = ['planning', 'first_draft', 'revision', 'final'];
  var FEEDBACK_TYPES = ['AI', 'teacher'];
  var STUDENT_RESPONSES = ['adopted', 'partially_adopted', 'not_adopted']; // 采纳 / 部分采纳 / 不采纳

  function normalizeText(v) { return (v === undefined || v === null) ? '' : String(v); }

  /* 补齐 versions / feedbacks（不改动原字段） */
  function ensureVersioned(journey) {
    if (!journey || typeof journey !== 'object') return journey;
    if (!Array.isArray(journey.versions)) journey.versions = [];
    if (!Array.isArray(journey.feedbacks)) journey.feedbacks = [];
    return journey;
  }

  /* 构造某时点的阶段 / 提纲快照 */
  function buildSnapshots(journey) {
    return {
      stagesSnapshot: deepClone(journey.stages || {}),
      outlineSnapshot: {
        outline: deepClone(journey.outline || null),
        outlineResponses: deepClone(journey.outlineResponses || {})
      }
    };
  }

  /* 从阶段数据拼出可读 content（用于 planning 快照的 content 字段） */
  function stageContentText(journey, stageKey) {
    var stage = (journey && journey.stages && journey.stages[stageKey]) || {};
    return Object.keys(stage).map(function (k) { return normalizeText(stage[k]); }).filter(Boolean).join('\n');
  }

  /* 去重判断：同语义内容已存在最新版本则不重复生成 */
  function shouldDedupe(versions, versionType, content, stageKey) {
    if (!Array.isArray(versions)) return false;
    var c = normalizeText(content);
    var i;
    if (versionType === 'first_draft' || versionType === 'revision') {
      for (i = versions.length - 1; i >= 0; i--) {
        if (versions[i].versionType === 'first_draft' || versions[i].versionType === 'revision') {
          return normalizeText(versions[i].content) === c;
        }
      }
      return false;
    }
    if (versionType === 'final') {
      for (i = versions.length - 1; i >= 0; i--) {
        if (versions[i].versionType === 'final') return normalizeText(versions[i].content) === c;
      }
      return false;
    }
    if (versionType === 'planning') {
      for (i = versions.length - 1; i >= 0; i--) {
        if (versions[i].versionType === 'planning' && versions[i].stageKey === stageKey) {
          return normalizeText(versions[i].content) === c;
        }
      }
      return false;
    }
    return false;
  }

  /* 是否已经存在初稿/修订类内容版本（用于决定 first_draft vs revision） */
  function hasDraftVersion(journey) {
    ensureVersioned(journey);
    return journey.versions.some(function (v) { return v.versionType === 'first_draft' || v.versionType === 'revision'; });
  }

  /* 纯函数：构造一个版本对象（不写入）；若去重则返回 null */
  function makeVersion(journey, opts) {
    ensureVersioned(journey);
    var versionType = opts.versionType;
    if (VERSION_TYPES.indexOf(versionType) === -1) return null;
    var content = normalizeText(opts.content);
    var stageKey = opts.stageKey || null;
    if (shouldDedupe(journey.versions, versionType, content, stageKey)) return null;
    var snaps = buildSnapshots(journey);
    var version = {
      versionId: randId('v'),
      journeyId: journey.id,
      studentId: journey.studentId || '',
      grade: journey.grade || '',
      versionNumber: journey.versions.length + 1,
      versionType: versionType,
      content: content,
      stagesSnapshot: snaps.stagesSnapshot,
      outlineSnapshot: snaps.outlineSnapshot,
      createdAt: nowIso(),
      createdBy: opts.createdBy || journey.studentId || 'student',
      source: opts.source || 'manual'
    };
    if (stageKey) version.stageKey = stageKey;
    return version;
  }

  /* 纯函数：构造反馈对象（不写入）；basedOnVersionId 必填（除非显式 opts.allowNoVersion） */
  function makeFeedback(journey, opts) {
    ensureVersioned(journey);
    var feedbackType = opts.feedbackType;
    if (FEEDBACK_TYPES.indexOf(feedbackType) === -1) return null;
    var basedOnVersionId = opts.basedOnVersionId || null;
    if (!basedOnVersionId && !opts.allowNoVersion) return null; // 强制关联版本
    var content = normalizeText(opts.feedbackContent);
    var fb = {
      feedbackId: randId('f'),
      journeyId: journey.id,
      basedOnVersionId: basedOnVersionId,
      feedbackType: feedbackType,
      feedbackContent: content,
      createdAt: nowIso(),
      reviewerId: opts.reviewerId || (feedbackType === 'AI' ? 'ai' : 'teacher'),
      studentResponse: opts.studentResponse || null,   // adopted / partially_adopted / not_adopted
      appliedStatus: opts.appliedStatus || 'pending'     // pending / applied / partial / dismissed
    };
    return fb;
  }

  /* ---------- 浏览器适配：读写主应用同源 localStorage ---------- */
  function hasLs() {
    try { return typeof window !== 'undefined' && !!window.localStorage; } catch (e) { return false; }
  }
  function loadAll() {
    if (typeof window !== 'undefined' && typeof window.getJourneys === 'function') {
      try { return window.getJourneys() || {}; } catch (e) { /* fallthrough */ }
    }
    if (hasLs()) {
      try { var raw = window.localStorage.getItem(JOURNEY_LS); return raw ? JSON.parse(raw) : {}; } catch (e) { return {}; }
    }
    return {};
  }
  function saveAll(all) {
    if (typeof window !== 'undefined' && typeof window.setJourneys === 'function') {
      try { window.setJourneys(all); return; } catch (e) { /* fallthrough */ }
    }
    if (hasLs()) {
      try { window.localStorage.setItem(JOURNEY_LS, JSON.stringify(all)); } catch (e) { /* 存储不可用 */ }
    }
  }

  function getJourneyRecord(journeyId) {
    var all = loadAll();
    var j = all[journeyId];
    return j ? ensureVersioned(j) : null;
  }
  function persistJourney(journey) {
    var all = loadAll();
    all[journey.id] = journey;
    saveAll(all);
    return journey;
  }

  /* ---------- 待同步队列（后端失败时不丢） ---------- */
  function enqueueSync(item) {
    if (!hasLs()) return;
    try {
      var raw = window.localStorage.getItem(SYNC_QUEUE_LS);
      var q = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(q)) q = [];
      q.push(item);
      window.localStorage.setItem(SYNC_QUEUE_LS, JSON.stringify(q));
    } catch (e) { /* 忽略 */ }
  }

  /* 最佳努力同步到后端；端点未实现（404）或失败时静默入队，绝不阻塞本地保存 */
  function syncToBackend(pathname, method, payload) {
    if (typeof window === 'undefined' || typeof window.fetch !== 'function') return; // node 环境不调用
    var body;
    try {
      body = (method === 'GET' || method === 'HEAD') ? undefined : JSON.stringify(payload || {});
    } catch (e) { return; }
    window.fetch(pathname, {
      method: method,
      headers: { 'Content-Type': 'application/json' },
      body: body
    }).then(function (r) {
      if (!r.ok) throw new Error('http ' + r.status);
    }).catch(function () {
      enqueueSync({ pathname: pathname, method: method, payload: payload, at: nowIso() });
    });
  }

  /* ---------- 公共 API ---------- */
  function listVersions(journeyId) {
    var j = getJourneyRecord(journeyId);
    if (!j) return [];
    return j.versions.slice().sort(function (a, b) { return a.versionNumber - b.versionNumber; });
  }
  function getVersion(journeyId, versionId) {
    var j = getJourneyRecord(journeyId);
    if (!j) return null;
    return j.versions.find(function (v) { return v.versionId === versionId; }) || null;
  }
  function latestVersion(journeyId, type) {
    var list = listVersions(journeyId);
    if (!list.length) return null;
    if (!type) return list[list.length - 1];
    for (var i = list.length - 1; i >= 0; i--) { if (list[i].versionType === type) return list[i]; }
    return null;
  }

  /* 追加版本：成功返回 version，去重返回 null */
  function addVersion(journeyId, opts) {
    var j = getJourneyRecord(journeyId);
    if (!j) return null;
    var v = makeVersion(j, opts);
    if (!v) return null; // 去重
    j.versions.push(v);
    persistJourney(j);
    syncToBackend('/api/compositions/' + encodeURIComponent(journeyId) + '/versions', 'POST', v);
    return v;
  }

  function listFeedbacks(journeyId) {
    var j = getJourneyRecord(journeyId);
    if (!j) return [];
    return j.feedbacks.slice().sort(function (a, b) { return (a.createdAt < b.createdAt ? -1 : 1); });
  }
  function addFeedback(journeyId, opts) {
    var j = getJourneyRecord(journeyId);
    if (!j) return null;
    var fb = makeFeedback(j, opts);
    if (!fb) return null;
    j.feedbacks.push(fb);
    persistJourney(j);
    syncToBackend('/api/compositions/' + encodeURIComponent(journeyId) + '/feedbacks', 'POST', fb);
    return fb;
  }
  function updateFeedbackResponse(journeyId, feedbackId, response) {
    var j = getJourneyRecord(journeyId);
    if (!j) return null;
    var fb = j.feedbacks.find(function (f) { return f.feedbackId === feedbackId; });
    if (!fb) return null;
    var r = response || {};
    if (r.studentResponse && STUDENT_RESPONSES.indexOf(r.studentResponse) !== -1) {
      fb.studentResponse = r.studentResponse;
      fb.appliedStatus = r.studentResponse === 'adopted' ? 'applied'
        : (r.studentResponse === 'partially_adopted' ? 'partial' : 'dismissed');
    }
    persistJourney(j);
    syncToBackend('/api/feedbacks/' + encodeURIComponent(feedbackId), 'PATCH',
      { studentResponse: fb.studentResponse, appliedStatus: fb.appliedStatus });
    return fb;
  }

  /* 同步整个 journey 到后端（用于迁移/创建） */
  function syncJourney(journeyId) {
    var j = getJourneyRecord(journeyId);
    if (!j) return;
    syncToBackend('/api/compositions/' + encodeURIComponent(journeyId), 'PUT', j);
  }

  /* 对外暴露的纯函数（便于 node 单测 & 主应用调用） */
  var pure = {
    VERSION_TYPES: VERSION_TYPES,
    FEEDBACK_TYPES: FEEDBACK_TYPES,
    STUDENT_RESPONSES: STUDENT_RESPONSES,
    ensureVersioned: ensureVersioned,
    buildSnapshots: buildSnapshots,
    shouldDedupe: shouldDedupe,
    hasDraftVersion: hasDraftVersion,
    makeVersion: makeVersion,
    makeFeedback: makeFeedback,
    stageContentText: stageContentText
  };

  var browserApi = {
    listVersions: listVersions,
    getVersion: getVersion,
    latestVersion: latestVersion,
    addVersion: addVersion,
    listFeedbacks: listFeedbacks,
    addFeedback: addFeedback,
    updateFeedbackResponse: updateFeedbackResponse,
    getJourneyRecord: getJourneyRecord,
    syncJourney: syncJourney
  };

  if (typeof window !== 'undefined') {
    window.writingStore = Object.assign({}, pure, browserApi);
  }
  /* node 单测：仅导出纯函数（不触碰 window/localStorage） */
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = pure;
  }
})();
