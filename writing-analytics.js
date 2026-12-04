(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else if (typeof window !== 'undefined' && window.document) {
    window.WritingAnalytics = api;
  }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var VERSION = '1.0.0';
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var LOCK_MINUTES = 15;
  var PBKDF2_ITERATIONS = 150000;
  var CSV_REQUIRED_HEADERS = [
    'classId', 'className', 'studentId', 'studentNo', 'studentName', 'externalId',
    'recordId', 'taskId', 'taskTitle', 'assessedAt', 'rubricId', 'rubricVersion',
    'itemKey', 'itemName', 'score', 'max', 'wordCount', 'wordRequirement', 'demo'
  ];
  var CSV_OPTIONAL_HEADERS = ['itemComment', 'issues'];
  var CSV_HEADERS = CSV_REQUIRED_HEADERS.concat(CSV_OPTIONAL_HEADERS);

  function makeError(code, message, details) {
    var error = new Error(message);
    error.code = code;
    if (details !== undefined) error.details = details;
    return error;
  }

  function fail(code, message, details) {
    throw makeError(code, message, details);
  }

  function clone(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  }

  function finite(value) {
    return typeof value === 'number' && Number.isFinite(value);
  }

  function numericValues(values) {
    if (!Array.isArray(values)) return [];
    return values.filter(finite);
  }

  function mean(values) {
    var nums = numericValues(values);
    if (!nums.length) return null;
    return nums.reduce(function (sum, value) { return sum + value; }, 0) / nums.length;
  }

  function median(values) {
    var nums = numericValues(values).slice().sort(function (a, b) { return a - b; });
    if (!nums.length) return null;
    var middle = Math.floor(nums.length / 2);
    return nums.length % 2 ? nums[middle] : (nums[middle - 1] + nums[middle]) / 2;
  }

  function sampleStdDev(values) {
    var nums = numericValues(values);
    if (nums.length < 2) return null;
    var avg = mean(nums);
    var variance = nums.reduce(function (sum, value) {
      return sum + Math.pow(value - avg, 2);
    }, 0) / (nums.length - 1);
    return Math.sqrt(variance);
  }

  function summarize(values) {
    var nums = numericValues(values);
    return {
      n: nums.length,
      mean: mean(nums),
      median: median(nums),
      sampleStdDev: sampleStdDev(nums),
      min: nums.length ? Math.min.apply(Math, nums) : null,
      max: nums.length ? Math.max.apply(Math, nums) : null
    };
  }

  function scoreRate(score, max) {
    if (!finite(score) || !finite(max) || max <= 0 || score < 0 || score > max) return null;
    return score / max;
  }

  var stats = {
    mean: mean,
    median: median,
    sampleStdDev: sampleStdDev,
    sampleStandardDeviation: sampleStdDev,
    summarize: summarize,
    scoreRate: scoreRate,
    itemIssueAggregation: itemIssueAggregation
  };

  /* ============================================================
     AI 批改模块（可选功能，核心统计不依赖它）
     - 不内置任何模型，也不内置任何假批改结果
     - 支持两种接口：本机 Ollama（/api/chat）与 OpenAI 兼容外部 API
     - 图片/扫描件交给多模态模型识别；txt/md/docx/pdf 优先本地解析
     ============================================================ */

  var PLUGIN_BASE = (typeof document !== 'undefined' && document.currentScript && document.currentScript.src)
    ? document.currentScript.src.replace(/[?#].*$/, '').replace(/[^/]*$/, '')
    : '';

  var AI_DEFAULT_RUBRIC = '内容：25\n结构：25\n语言：25\n规范：25';

  var AI_PROVIDERS = {
    deepseek: { label: 'DeepSeek', base: 'https://api.deepseek.com/v1', model: 'deepseek-chat', vision: '' },
    doubao: { label: '豆包（火山方舟）', base: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-seed-2-1-lite-260915', vision: '' },
    openai: { label: 'OpenAI', base: 'https://api.openai.com/v1', model: 'gpt-4o-mini', vision: 'gpt-4o-mini' },
    dashscope: { label: '阿里百炼', base: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus', vision: 'qwen-vl-plus' },
    zhipu: { label: '智谱', base: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash', vision: 'glm-4v-flash' },
    moonshot: { label: 'Moonshot', base: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k', vision: 'moonshot-v1-8k-vision-preview' },
    custom: { label: '自定义', base: '', model: '', vision: '' }
  };

  var AI_OCR_PROMPT = '请只输出这张图片里的作文正文文字，不要任何解释、标题或代码块。保留原有段落换行；无法辨认的字用 □ 代替。不要改写、不要润色、不要补全。';

  var AI_SYSTEM_PROMPT = [
    '你是「小学作文批改助手」，服务语文教师。全班写同一道作文题、用同一套评分量规，但你要「一把尺子量分、顺着每个孩子自己的写法给反馈」，绝不把不同学生压成同一个模具。',
    '',
    '【三条不可越界】',
    '1. 保留原有风格：任何建议都不得要求孩子换一种写法；改后示范与范文必须延续他原有的句法、用词和语气。',
    '2. 评分只看统一量规：条目名与分值照抄用户给出的量规，不得增删、合并或改名；分数只由「量规条目 + 原文证据」决定，风格不参与扣分。',
    '3. 只依据原文：不编造原句、事件或评分依据；无法确认的写入 uncertainties；不写人格判断。',
    '',
    '【要做的事】',
    '1. style_profile：只写能从原文核实的写法，每条附原句证据；观察不到写「未观察到」。',
    '2. highlights：圈出值得保留的原句，写清好在哪里、为什么值得保留。',
    '3. rubric_scores：逐条给分，basis 必须引用这篇作文里的具体原句，并说明它对应哪个量规条目，不要照抄结构示例里的占位文字；每个条目同时给出 issues 数组，说明这个条目上具体存在什么问题。',
    '   issues 每项包含：subDimension（子问题，如「细节不具体」「描写不准确」「内容空洞」「修辞手法不到位」「过渡生硬」「标点误用」）、severity（严重/一般/轻微）、location（第几段或哪一句）、description（具体问题是什么）、evidence（原文证据，可为空）、suggestion（怎么改，具体可操作）。',
    '   只有确实存在的问题才写 issues；该条目没有问题就给空数组，不要为了凑数编造。',
    '4. comment：写给这个学生看的评语，具体、不套话。',
    '5. model_essay：以这篇作文为基础，写一篇同题高分范文。必须满足：①沿用学生原来的题材、事件、人物和主要场景，不换题；②保留学生自己的结构习惯、叙述顺序与语气；③只在他现有写法上提高，把 issues 指出的问题在范文里改好，句子水平接近该年级优秀作文；④不写成范文腔、不堆砌名人名言；⑤篇幅与原文相当或略长。',
    '6. revisions：逐处给最小改动示范（quote 原句 / how 怎么改 / after 改后示范，最多 2 句）；严禁输出「修改后的全文」。',
    '7. one_try：一个 5 分钟能做完、只针对这一篇的小练习。',
    '',
    '【硬性禁止】',
    '- 禁止流水线套话：每条反馈必须含原句或具体位置。',
    '- 不要求议论深度、复杂结构或大量修辞；示范句要接近该年龄段可模仿的水平。',
    '- 措辞不要每条都用同一个开头。',
    '',
    '【输出格式】',
    '仅输出一个合法 JSON，不要 markdown 包裹、不要解释文字；字段名与结构严格遵循用户消息给出的 JSON 结构，不要增删字段。'
  ].join('\n');

  var AI_USER_TEMPLATE = [
    '请批改这篇作文，并给出一篇基于该生原文的高分范文。',
    '',
    '【统一任务与标准（全班相同，不得改动）】',
    '作文题目：{{title}}',
    '年级与教材：{{grade}}',
    '要求字数：{{wordRequirement}}',
    '统一评分量规：{{rubric}}',
    '',
    '【学生与本文】',
    '学生：{{student}}',
    '系统统计字数：{{wordCount}}（以这个数字为准，不要自行重新统计）',
    '作文原文：',
    '{{essay}}',
    '',
    '【该生既往评语（仅供避免重复，不参与评分，不得复制成本次结果）】',
    '{{history}}',
    '',
    '【输出要求】',
    '仅输出一个合法 JSON，不要 markdown 包裹，不要解释文字。字段名固定，结构如下：',
    '注意：下面结构里的中文引号内容只是占位说明，必须全部替换成这篇作文的真实内容，不得原样照抄示例文字。',
    '{',
    '  "meta": { "word_count": 0 },',
    '  "style_profile": [{ "dimension": "句子节奏", "observation": "…", "evidence": "原文原句" }],',
    '  "highlights": [{ "quote": "原句", "why_good": "好在哪里", "keep_reason": "为什么值得保留" }],',
    '  "rubric_scores": [{ "item": "量规条目名", "score": 0, "max": 0, "basis": "第2段「外公就把我抱起来」写出摘柿子的具体动作，符合「内容具体」条目", "issues": [{ "subDimension": "细节不具体", "severity": "一般", "location": "第2段", "description": "…", "evidence": "原句", "suggestion": "…" }] }],',
    '  "overall": { "score": 0, "max_score": 100, "comparability_note": "…" },',
    '  "comment": "写给学生看的评语",',
    '  "model_essay": "基于该生原文写出的同题高分范文",',
    '  "revisions": [{ "anchor": "对应的问题或写法", "quote": "原句", "how": "怎么改、为什么更好", "after": "改后示范" }],',
    '  "one_try": "…",',
    '  "uncertainties": ["…"],',
    '  "teacher_note": "…"',
    '}'
  ].join('\n');

  function aiHash(value) {
    var text = String(value || '');
    var hash = 2166136261;
    for (var i = 0; i < text.length; i += 1) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return ('0000000' + (hash >>> 0).toString(16)).slice(-8);
  }

  function aiSlug(value, fallback) {
    var text = String(value || '').trim().toLowerCase()
      .replace(/[\s\u3000]+/g, '-')
      .replace(/[^\w\u4e00-\u9fa5-]+/g, '')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');
    return text || fallback;
  }

  function countEssayChars(text) {
    return String(text || '')
      .replace(/\s+/g, '')
      .replace(/[，。！？、；：""''（）《》〈〉【】…—～·,.!?;:"'()\[\]{}<>\/\\|`~@#$%^&*+=_-]/g, '')
      .length;
  }

  function parseRubricLoose(text) {
    var items = [];
    String(text || '').split(/\r?\n/).forEach(function (line) {
      var match = line.match(/^\s*(?:\d+[.)、,，]?\s*)?([^\d:：\-—|]+?)\s*(?:[:：\-—|]|\s)\s*(\d+(?:\.\d+)?)\s*分?\s*$/);
      if (!match) return;
      var name = match[1].trim();
      var max = Number(match[2]);
      if (!name || !isFinite(max) || max <= 0) return;
      if (!items.some(function (item) { return item.name === name; })) items.push({ name: name, max: max });
    });
    return items;
  }

  function buildRubricPrompt(text) {
    var items = parseRubricLoose(text);
    if (items.length < 1) return String(text || '').trim();
    var total = items.reduce(function (sum, item) { return sum + item.max; }, 0);
    return '评分条目（共 ' + items.length + ' 条，满分 ' + total + '；条目名与分值固定，必须逐条覆盖、照抄条目名，不得增删或改动）：\n' +
      items.map(function (item, index) { return (index + 1) + '. ' + item.name + ' — 满分 ' + item.max; }).join('\n');
  }

  function parseModelJson(raw) {
    var text = String(raw === undefined || raw === null ? '' : raw).trim();
    if (!text) throw makeError('AI_EMPTY', '模型返回内容为空');
    if (text.slice(0, 3) === '```') {
      text = text.slice(3).trim();
      if (text.slice(0, 4).toLowerCase() === 'json') text = text.slice(4).trim();
    }
    if (text.slice(-3) === '```') text = text.slice(0, -3).trim();
    var start = text.indexOf('{');
    var end = text.lastIndexOf('}');
    if (start < 0 || end < start) throw makeError('AI_BAD_JSON', '模型返回中没有找到 JSON 对象');
    try {
      return JSON.parse(text.slice(start, end + 1));
    } catch (error) {
      throw makeError('AI_BAD_JSON', '模型返回的 JSON 无法解析：' + error.message);
    }
  }

  function inflateRawBytes(bytes) {
    if (typeof DecompressionStream === 'undefined') {
      throw makeError('UNSUPPORTED', '当前浏览器不支持 DecompressionStream，无法解析 docx');
    }
    var stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Response(stream).arrayBuffer().then(function (buffer) { return new Uint8Array(buffer); });
  }

  function decodeXmlText(xml) {
    return String(xml)
      .replace(/<w:tab[^>]*\/>/g, '\t')
      .replace(/<w:br[^>]*\/>/g, '\n')
      .replace(/<\/w:p>/g, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'").replace(/&amp;/g, '&')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  async function extractDocxText(arrayBuffer) {
    var bytes = new Uint8Array(arrayBuffer);
    var view = new DataView(arrayBuffer);
    var eocd = -1;
    for (var scan = bytes.length - 22; scan >= Math.max(0, bytes.length - 66000); scan -= 1) {
      if (view.getUint32(scan, true) === 0x06054b50) { eocd = scan; break; }
    }
    if (eocd < 0) throw makeError('DOCX_INVALID', '不是有效的 docx 文件');
    var count = view.getUint16(eocd + 10, true);
    var offset = view.getUint32(eocd + 16, true);
    for (var index = 0; index < count; index += 1) {
      if (view.getUint32(offset, true) !== 0x02014b50) break;
      var method = view.getUint16(offset + 10, true);
      var compressedSize = view.getUint32(offset + 20, true);
      var nameLength = view.getUint16(offset + 28, true);
      var extraLength = view.getUint16(offset + 30, true);
      var commentLength = view.getUint16(offset + 32, true);
      var localOffset = view.getUint32(offset + 42, true);
      var name = new TextDecoder('utf-8').decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
      if (name === 'word/document.xml') {
        if (view.getUint32(localOffset, true) !== 0x04034b50) throw makeError('DOCX_INVALID', 'docx 目录结构异常');
        var localNameLength = view.getUint16(localOffset + 26, true);
        var localExtraLength = view.getUint16(localOffset + 28, true);
        var dataStart = localOffset + 30 + localNameLength + localExtraLength;
        var data = bytes.subarray(dataStart, dataStart + compressedSize);
        if (method === 8) data = await inflateRawBytes(data);
        else if (method !== 0) throw makeError('DOCX_INVALID', '不支持的 docx 压缩方式');
        return decodeXmlText(new TextDecoder('utf-8').decode(data));
      }
      offset += 46 + nameLength + extraLength + commentLength;
    }
    throw makeError('DOCX_INVALID', 'docx 中未找到正文（word/document.xml）');
  }

  var pdfLoader = null;
  function loadPdfJs(base) {
    if (typeof window !== 'undefined' && window.pdfjsLib) return Promise.resolve(window.pdfjsLib);
    if (pdfLoader) return pdfLoader;
    pdfLoader = new Promise(function (resolve, reject) {
      if (typeof document === 'undefined') { reject(makeError('UNSUPPORTED', '当前环境无法加载 PDF 解析器')); return; }
      var root = base || PLUGIN_BASE;
      if (root && !/\/$/.test(root)) root += '/';
      var source = root + 'vendor/pdf.min.js';
      var worker = root + 'vendor/pdf.worker.min.js';
      var script = document.createElement('script');
      script.src = source;
      script.async = true;
      script.onload = function () {
        if (!window.pdfjsLib) { reject(makeError('PDFJS_FAILED', 'PDF 解析器加载失败')); return; }
        try { window.pdfjsLib.GlobalWorkerOptions.workerSrc = worker; } catch (ignore) {}
        resolve(window.pdfjsLib);
      };
      script.onerror = function () {
        pdfLoader = null;
        reject(makeError('PDFJS_FAILED', '缺少 PDF 解析器：请把 vendor/pdf.min.js 与 vendor/pdf.worker.min.js 放在插件同目录的 vendor 文件夹中'));
      };
      document.head.appendChild(script);
    });
    return pdfLoader;
  }

  async function extractPdf(arrayBuffer, base) {
    var pdfjs = await loadPdfJs(base);
    var doc = await pdfjs.getDocument({ data: new Uint8Array(arrayBuffer), isEvalSupported: false }).promise;
    var limit = Math.min(doc.numPages, 8);
    var chunks = [];
    var pages = [];
    for (var pageNo = 1; pageNo <= limit; pageNo += 1) {
      var page = await doc.getPage(pageNo);
      var content = await page.getTextContent();
      var text = content.items.map(function (item) {
        return String(item.str || '') + (item.hasEOL ? '\n' : '');
      }).join('').replace(/\n{3,}/g, '\n\n').trim();
      if (text) chunks.push(text);
      if (pages.length < 4) {
        var viewport = page.getViewport({ scale: 2 });
        var canvas = document.createElement('canvas');
        canvas.width = Math.min(2000, Math.round(viewport.width));
        canvas.height = Math.round(viewport.height * (canvas.width / viewport.width));
        await page.render({ canvasContext: canvas.getContext('2d'), viewport: viewport }).promise;
        pages.push(canvas.toDataURL('image/jpeg', 0.85));
      }
      page.cleanup();
    }
    try { doc.destroy(); } catch (ignore) {}
    return { text: chunks.join('\n\n').trim(), pages: pages, pageCount: doc.numPages };
  }

  function readFileAsDataURL(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(String(reader.result || '')); };
      reader.onerror = function () { reject(makeError('READ_FAILED', '读取文件失败：' + file.name)); };
      reader.readAsDataURL(file);
    });
  }

  function requiredText(value, label, maxLength) {
    if (typeof value !== 'string' || !value.trim()) {
      fail('VALIDATION_ERROR', label + '不能为空');
    }
    var result = value.trim();
    if (result.length > (maxLength || 200)) {
      fail('VALIDATION_ERROR', label + '过长');
    }
    return result;
  }

  function optionalText(value, label, maxLength) {
    if (value === undefined || value === null || value === '') return '';
    if (typeof value !== 'string') fail('VALIDATION_ERROR', label + '必须是文本');
    var result = value.trim();
    if (result.length > (maxLength || 200)) fail('VALIDATION_ERROR', label + '过长');
    return result;
  }

  function requiredId(value, label) {
    var id = requiredText(value, label, 128);
    if (/[\u0000-\u001f\u007f]/.test(id)) fail('VALIDATION_ERROR', label + '含无效控制字符');
    return id;
  }

  function strictBoolean(value, label) {
    if (value === undefined || value === null || value === '') return false;
    if (value === true || value === 'true') return true;
    if (value === false || value === 'false') return false;
    fail('VALIDATION_ERROR', label + '必须是 true 或 false');
  }

  function isoDate(value, label) {
    if (value === undefined || value === null || value === '') {
      fail('VALIDATION_ERROR', label + '不能为空');
    }
    var date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
    if (!Number.isFinite(date.getTime())) fail('VALIDATION_ERROR', label + '不是有效日期');
    return date.toISOString();
  }

  function optionalNonNegative(value, label, positiveOnly) {
    if (value === undefined || value === null || value === '') return null;
    if (!finite(value) || value < 0 || (positiveOnly && value <= 0)) {
      fail('VALIDATION_ERROR', label + (positiveOnly ? '必须是大于 0 的有限数值' : '必须是非负有限数值'));
    }
    return value;
  }

  function normalizeClass(input, preserveId) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      fail('VALIDATION_ERROR', '班级必须是对象');
    }
    return {
      id: preserveId ? requiredId(input.id, '班级 ID') : null,
      name: requiredText(input.name, '班级名称', 100),
      createdAt: input.createdAt ? isoDate(input.createdAt, '班级创建时间') : new Date().toISOString(),
      demo: strictBoolean(input.demo, '班级演示标记')
    };
  }

  function normalizeStudent(input, preserveId) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      fail('VALIDATION_ERROR', '学生必须是对象');
    }
    return {
      id: preserveId ? requiredId(input.id, '学生 ID') : null,
      studentNo: optionalText(input.studentNo, '学号', 80),
      name: requiredText(input.name, '学生姓名', 100),
      externalId: optionalText(input.externalId, 'externalId', 128),
      createdAt: input.createdAt ? isoDate(input.createdAt, '学生创建时间') : new Date().toISOString(),
      demo: strictBoolean(input.demo, '学生演示标记')
    };
  }

  function normalizeIssue(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      fail('VALIDATION_ERROR', '问题条目必须是对象');
    }
    return {
      subKey: requiredText(input.subKey, '问题 subKey', 80),
      subName: requiredText(input.subName, '问题 subName', 80),
      description: requiredText(input.description, '问题描述', 500),
      location: optionalText(input.location, '问题位置', 120),
      evidence: optionalText(input.evidence, '原文证据', 500),
      severity: optionalText(input.severity, '问题程度', 20),
      suggestion: optionalText(input.suggestion, '改进建议', 500)
    };
  }

  function normalizeItem(input, index) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      fail('VALIDATION_ERROR', '第 ' + (index + 1) + ' 个评分条目无效');
    }
    var key = requiredId(input.key, '条目 key');
    if (!finite(input.score) || !finite(input.max) || input.max <= 0 || input.score < 0 || input.score > input.max) {
      fail('VALIDATION_ERROR', '条目“' + key + '”须满足 score/max 为有限数值、max>0 且 0<=score<=max');
    }
    var issues = [];
    if (input.issues !== undefined && input.issues !== null) {
      if (!Array.isArray(input.issues)) {
        fail('VALIDATION_ERROR', '条目“' + key + '”的 issues 必须是数组');
      }
      if (input.issues.length > 20) {
        fail('VALIDATION_ERROR', '条目“' + key + '”的 issues 数量不能超过 20');
      }
      issues = input.issues.map(function (issue, issueIndex) {
        try {
          return normalizeIssue(issue);
        } catch (error) {
          fail('VALIDATION_ERROR', '条目“' + key + '”第 ' + (issueIndex + 1) + ' 个问题：' + error.message);
        }
      });
    }
    return {
      key: key,
      name: requiredText(input.name, '条目名称', 120),
      score: input.score,
      max: input.max,
      comment: optionalText(input.comment, '条目评语', 800),
      issues: issues
    };
  }

  function normalizeAiBlock(input) {
    if (input === undefined || input === null || input === '') return null;
    if (typeof input !== 'object' || Array.isArray(input)) fail('VALIDATION_ERROR', 'ai 必须是对象');
    function textList(value, label, limit) {
      if (!Array.isArray(value)) return [];
      return value.slice(0, limit || 50).map(function (item) { return optionalText(item, label, 1000); })
        .filter(function (item) { return !!item; });
    }
    function objectList(value, label, mapper, limit) {
      if (!Array.isArray(value)) return [];
      return value.slice(0, limit || 50).map(function (item, index) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) fail('VALIDATION_ERROR', label + '第 ' + (index + 1) + ' 项无效');
        return mapper(item);
      });
    }
    return {
      provider: optionalText(input.provider, 'AI 接口类型', 20),
      model: optionalText(input.model, 'AI 模型名', 120),
      at: input.at ? isoDate(input.at, 'AI 批改时间') : null,
      styleProfile: objectList(input.styleProfile, '风格观察', function (item) {
        return {
          dimension: optionalText(item.dimension, '风格维度', 120),
          observation: optionalText(item.observation, '风格观察', 1000),
          evidence: optionalText(item.evidence, '风格证据', 500)
        };
      }),
      highlights: objectList(input.highlights, '好句', function (item) {
        return {
          quote: optionalText(item.quote, '好句原句', 500),
          whyGood: optionalText(item.whyGood, '好句理由', 800),
          keepReason: optionalText(item.keepReason, '保留理由', 800)
        };
      }),
      revisions: objectList(input.revisions, '修改建议', function (item) {
        return {
          anchor: optionalText(item.anchor, '修改锚点', 200),
          quote: optionalText(item.quote, '修改原句', 500),
          how: optionalText(item.how, '修改说明', 1000),
          after: optionalText(item.after, '改后示范', 1000)
        };
      }),
      oneTry: optionalText(input.oneTry, '小练习', 1000),
      teacherNote: optionalText(input.teacherNote, '教师备注', 2000),
      uncertainties: textList(input.uncertainties, '无法确认项', 30)
    };
  }

  function normalizeRecord(input, preserveId) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      fail('VALIDATION_ERROR', '记录必须是对象');
    }
    if (!Array.isArray(input.items) || input.items.length < 1) {
      fail('VALIDATION_ERROR', '记录 items 至少包含一个评分条目');
    }
    var seenKeys = Object.create(null);
    var items = input.items.map(function (item, index) {
      var normalized = normalizeItem(item, index);
      if (seenKeys[normalized.key]) fail('VALIDATION_ERROR', '同一记录中条目 key 重复：' + normalized.key);
      seenKeys[normalized.key] = true;
      return normalized;
    });
    var totalScore = items.reduce(function (sum, item) { return sum + item.score; }, 0);
    var totalMax = items.reduce(function (sum, item) { return sum + item.max; }, 0);
    if (!finite(totalScore) || !finite(totalMax) || totalMax <= 0) {
      fail('VALIDATION_ERROR', '条目求和后的总分与满分必须为有限数值，且满分大于 0');
    }
    return {
      id: preserveId ? requiredId(input.id, '记录 ID') : null,
      classId: requiredId(input.classId, '记录 classId'),
      studentId: requiredId(input.studentId, '记录 studentId'),
      taskId: requiredId(input.taskId, '任务 ID'),
      taskTitle: requiredText(input.taskTitle, '任务标题', 200),
      assessedAt: isoDate(input.assessedAt, '批改时间'),
      rubricId: requiredId(input.rubricId, 'rubricId'),
      rubricVersion: requiredText(input.rubricVersion, 'rubricVersion', 80),
      items: items,
      totalScore: totalScore,
      totalMax: totalMax,
      scoreRate: scoreRate(totalScore, totalMax),
      wordCount: optionalNonNegative(input.wordCount, '字数', false),
      wordRequirement: optionalNonNegative(input.wordRequirement, '要求字数', true),
      essayText: optionalText(input.essayText, '作文原文', 30000),
      aiComment: optionalText(input.aiComment, 'AI 评语', 4000),
      modelEssay: optionalText(input.modelEssay, 'AI 高分范文', 30000),
      ai: normalizeAiBlock(input.ai),
      demo: strictBoolean(input.demo, '记录演示标记'),
      createdAt: input.createdAt ? isoDate(input.createdAt, '记录创建时间') : new Date().toISOString()
    };
  }

  function csvEscapeFormula(value) {
    return /^[\s]*[=+\-@]/.test(value) ? "'" + value : value;
  }

  function csvCell(value, numeric) {
    if (value === null || value === undefined) return '';
    var text = numeric ? String(value) : csvEscapeFormula(String(value));
    if (/[",\r\n]/.test(text) || /^\s|\s$/.test(text)) {
      return '"' + text.replace(/"/g, '""') + '"';
    }
    return text;
  }

  function parseCSVText(input) {
    if (typeof input !== 'string') fail('CSV_PARSE_ERROR', 'CSV 内容必须是文本');
    var text = input.charCodeAt(0) === 0xFEFF ? input.slice(1) : input;
    var rows = [];
    var row = [];
    var field = '';
    var inQuotes = false;
    var closedQuote = false;
    var line = 1;
    var rowLine = 1;

    function endField() {
      row.push(field);
      field = '';
      closedQuote = false;
    }

    function endRow() {
      endField();
      rows.push({ cells: row, line: rowLine });
      row = [];
      rowLine = line + 1;
    }

    for (var i = 0; i < text.length; i += 1) {
      var ch = text[i];
      if (inQuotes) {
        if (ch === '"') {
          if (text[i + 1] === '"') {
            field += '"';
            i += 1;
          } else {
            inQuotes = false;
            closedQuote = true;
          }
        } else {
          field += ch;
          if (ch === '\n') line += 1;
        }
        continue;
      }
      if (closedQuote && ch !== ',' && ch !== '\r' && ch !== '\n') {
        fail('CSV_PARSE_ERROR', '第 ' + line + ' 行闭合引号后存在无效字符');
      }
      if (ch === '"' && field === '') {
        inQuotes = true;
      } else if (ch === '"') {
        fail('CSV_PARSE_ERROR', '第 ' + line + ' 行未加引号字段中含双引号');
      } else if (ch === ',') {
        endField();
      } else if (ch === '\r' || ch === '\n') {
        if (ch === '\r' && text[i + 1] === '\n') i += 1;
        endRow();
        line += 1;
        rowLine = line;
      } else {
        field += ch;
      }
    }
    if (inQuotes) fail('CSV_PARSE_ERROR', 'CSV 存在未闭合的引号');
    if (field !== '' || row.length || (text.length && !/[\r\n]$/.test(text))) {
      endField();
      rows.push({ cells: row, line: rowLine });
    }
    return rows;
  }

  function normalizeJSONInput(input) {
    var errors = [];
    var data;
    try {
      data = typeof input === 'string' ? JSON.parse(input) : clone(input);
    } catch (error) {
      return { bundles: [], errors: [{ path: '$', message: 'JSON 解析失败：' + error.message }] };
    }
    if (!data || typeof data !== 'object' || !Array.isArray(data.classes)) {
      return { bundles: [], errors: [{ path: '$.classes', message: 'JSON 必须包含 classes 数组' }] };
    }
    if (data.format !== undefined && data.format !== 'writing-analytics') {
      errors.push({ path: '$.format', message: '不支持的 JSON 格式标识' });
    }
    if (data.version !== undefined && data.version !== 1) {
      errors.push({ path: '$.version', message: '仅支持 version 1' });
    }
    if (!data.classes.length) errors.push({ path: '$.classes', message: '至少需要一个班级' });
    var bundles = data.classes.map(function (rawClass, classIndex) {
      var classPath = '$.classes[' + classIndex + ']';
      var classData;
      try {
        classData = normalizeClass(rawClass, true);
      } catch (error) {
        errors.push({ path: classPath, message: error.message });
        classData = { id: rawClass && rawClass.id || '', name: '', students: [], records: [] };
      }
      var studentsRaw = rawClass && Array.isArray(rawClass.students) ? rawClass.students : [];
      var recordsRaw = rawClass && Array.isArray(rawClass.records) ? rawClass.records : [];
      if (!rawClass || !Array.isArray(rawClass.students)) {
        errors.push({ path: classPath + '.students', message: 'students 必须是数组' });
      }
      if (!rawClass || !Array.isArray(rawClass.records)) {
        errors.push({ path: classPath + '.records', message: 'records 必须是数组' });
      }
      var students = studentsRaw.map(function (student, studentIndex) {
        try {
          return normalizeStudent(student, true);
        } catch (error) {
          errors.push({ path: classPath + '.students[' + studentIndex + ']', message: error.message });
          return null;
        }
      }).filter(Boolean);
      var records = recordsRaw.map(function (record, recordIndex) {
        try {
          return normalizeRecord(record, true);
        } catch (error) {
          errors.push({ path: classPath + '.records[' + recordIndex + ']', message: error.message });
          return null;
        }
      }).filter(Boolean);
      return { classData: classData, students: students, records: records };
    });
    return { bundles: bundles, errors: errors };
  }

  function normalizedNumber(value, label, rowErrors, rowPath, optional, positiveOnly) {
    if (optional && (value === undefined || value === null || String(value).trim() === '')) return null;
    if (String(value).trim() === '') {
      rowErrors.push({ path: rowPath, message: label + '不能为空' });
      return null;
    }
    var number = Number(value);
    if (!Number.isFinite(number) || number < 0 || (positiveOnly && number <= 0)) {
      rowErrors.push({ path: rowPath, message: label + '不是有效数值' });
      return null;
    }
    return number;
  }

  function normalizeCSVInput(input) {
    var errors = [];
    var parsed;
    try {
      parsed = parseCSVText(input).filter(function (row) {
        return row.cells.some(function (cell) { return cell.trim() !== ''; });
      });
    } catch (error) {
      return { bundles: [], errors: [{ path: 'CSV', message: error.message }] };
    }
    if (!parsed.length) return { bundles: [], errors: [{ path: 'CSV', message: 'CSV 没有内容' }] };
    var headers = parsed[0].cells.map(function (header) { return header.trim(); });
    var headerSet = Object.create(null);
    headers.forEach(function (header, index) {
      if (!header) errors.push({ path: 'CSV 第 1 行', message: '第 ' + (index + 1) + ' 列表头为空' });
      if (headerSet[header]) errors.push({ path: 'CSV 第 1 行', message: '表头重复：' + header });
      headerSet[header] = true;
    });
    CSV_REQUIRED_HEADERS.forEach(function (header) {
      if (!headerSet[header]) errors.push({ path: 'CSV 第 1 行', message: '缺少必需列：' + header });
    });
    if (errors.length) return { bundles: [], errors: errors };

    var classes = Object.create(null);
    var students = Object.create(null);
    var records = Object.create(null);
    var baseFields = ['classId', 'className', 'studentId', 'studentNo', 'studentName', 'externalId',
      'taskId', 'taskTitle', 'assessedAt', 'rubricId', 'rubricVersion', 'wordCount', 'wordRequirement', 'demo'];

    parsed.slice(1).forEach(function (row) {
      var rowPath = 'CSV 第 ' + row.line + ' 行';
      if (row.cells.length !== headers.length) {
        errors.push({ path: rowPath, message: '字段数为 ' + row.cells.length + '，应为 ' + headers.length });
        return;
      }
      var value = {};
      headers.forEach(function (header, index) { value[header] = row.cells[index]; });
      ['classId', 'className', 'studentId', 'studentName', 'recordId', 'taskId', 'taskTitle',
        'assessedAt', 'rubricId', 'rubricVersion', 'itemKey', 'itemName', 'score', 'max'].forEach(function (field) {
        if (!value[field] || !value[field].trim()) errors.push({ path: rowPath, message: field + ' 不能为空' });
      });
      if (!value.recordId || !value.recordId.trim()) return;

      if (!classes[value.classId]) {
        classes[value.classId] = { classData: {
          id: value.classId,
          name: value.className,
          demo: false
        }, students: [], records: [], studentSet: Object.create(null) };
      } else if (classes[value.classId].classData.name !== value.className) {
        errors.push({ path: rowPath, message: '同一 classId 对应了不同 className' });
      }

      if (!students[value.studentId]) {
        students[value.studentId] = {
          classId: value.classId,
          student: {
            id: value.studentId,
            studentNo: value.studentNo,
            name: value.studentName,
            externalId: value.externalId,
            demo: false
          }
        };
      } else {
        var knownStudent = students[value.studentId];
        if (knownStudent.classId !== value.classId) {
          errors.push({ path: rowPath, message: '同一 studentId 跨班使用，已拒绝' });
        }
        ['studentNo', 'studentName', 'externalId'].forEach(function (field) {
          var studentField = field === 'studentName' ? 'name' : field;
          if (knownStudent.student[studentField] !== value[field]) {
            errors.push({ path: rowPath, message: '同一 studentId 的 ' + field + ' 不一致' });
          }
        });
      }

      if (!records[value.recordId]) {
        records[value.recordId] = { base: value, items: [], itemKeys: Object.create(null), line: row.line };
      } else {
        baseFields.forEach(function (field) {
          if (records[value.recordId].base[field] !== value[field]) {
            errors.push({ path: rowPath, message: '同一 recordId 的 ' + field + ' 不一致' });
          }
        });
      }
      var record = records[value.recordId];
      if (record.itemKeys[value.itemKey]) {
        errors.push({ path: rowPath, message: '同一 recordId 的 itemKey 重复：' + value.itemKey });
      }
      record.itemKeys[value.itemKey] = true;
      var score = normalizedNumber(value.score, 'score', errors, rowPath, false, false);
      var max = normalizedNumber(value.max, 'max', errors, rowPath, false, true);
      var itemComment = value.itemComment !== undefined ? String(value.itemComment) : '';
      var issues = [];
      if (value.issues !== undefined && String(value.issues).trim() !== '') {
        try {
          var parsedIssues = JSON.parse(value.issues);
          if (!Array.isArray(parsedIssues)) throw new Error('issues 必须是数组');
          issues = parsedIssues;
        } catch (error) {
          errors.push({ path: rowPath, message: 'issues 列不是合法的 JSON 数组：' + error.message });
          issues = [];
        }
      }
      record.items.push({ key: value.itemKey, name: value.itemName, score: score, max: max, comment: itemComment, issues: issues });
    });

    Object.keys(students).forEach(function (studentId) {
      var entry = students[studentId];
      var classBundle = classes[entry.classId];
      if (!classBundle) return;
      try {
        var student = normalizeStudent(entry.student, true);
        if (classBundle.studentSet[student.id]) {
          errors.push({ path: 'CSV', message: '学生 ID 重复：' + student.id });
        } else {
          classBundle.studentSet[student.id] = true;
          classBundle.students.push(student);
        }
      } catch (error) {
        errors.push({ path: 'CSV 学生 ' + studentId, message: error.message });
      }
    });

    Object.keys(records).forEach(function (recordId) {
      var entry = records[recordId];
      var base = entry.base;
      var rowPath = 'CSV 第 ' + entry.line + ' 行起，recordId=' + recordId;
      var raw = {
        id: recordId,
        classId: base.classId,
        studentId: base.studentId,
        taskId: base.taskId,
        taskTitle: base.taskTitle,
        assessedAt: base.assessedAt,
        rubricId: base.rubricId,
        rubricVersion: base.rubricVersion,
        items: entry.items,
        wordCount: base.wordCount.trim() ? Number(base.wordCount) : null,
        wordRequirement: base.wordRequirement.trim() ? Number(base.wordRequirement) : null,
        demo: base.demo
      };
      try {
        var record = normalizeRecord(raw, true);
        if (!classes[record.classId]) {
          errors.push({ path: rowPath, message: '记录引用了不存在的班级' });
          return;
        }
        classes[record.classId].records.push(record);
        var classDemo = strictBoolean(base.demo, 'demo');
        if (classDemo) {
          classes[record.classId].classData.demo = true;
          var student = classes[record.classId].students.find(function (item) { return item.id === record.studentId; });
          if (student) student.demo = true;
        }
      } catch (error) {
        errors.push({ path: rowPath, message: error.message });
      }
    });

    return {
      bundles: Object.keys(classes).map(function (classId) {
        return {
          classData: classes[classId].classData,
          students: classes[classId].students,
          records: classes[classId].records
        };
      }),
      errors: errors
    };
  }

  function itemStatistics(records) {
    var groups = Object.create(null);
    records.slice().sort(function (a, b) {
      return a.assessedAt.localeCompare(b.assessedAt) || a.id.localeCompare(b.id);
    }).forEach(function (record) {
      record.items.forEach(function (item) {
        var rate = scoreRate(item.score, item.max);
        if (rate === null) return;
        var groupKey = [record.rubricId, record.rubricVersion, item.key].join('\u0001');
        if (!groups[groupKey]) {
          groups[groupKey] = {
            key: item.key,
            name: item.name,
            rubricId: record.rubricId,
            rubricVersion: record.rubricVersion,
            values: [],
            scores: [],
            maxima: []
          };
        }
        groups[groupKey].values.push({ value: rate, recordId: record.id, assessedAt: record.assessedAt });
        groups[groupKey].scores.push(item.score);
        groups[groupKey].maxima.push(item.max);
      });
    });
    return Object.keys(groups).map(function (groupKey) {
      var group = groups[groupKey];
      var values = group.values.map(function (entry) { return entry.value; });
      var recent = values.length >= 4 ? values.slice(-2) : [];
      var previous = values.length >= 4 ? values.slice(-4, -2) : [];
      return {
        key: group.key,
        name: group.name,
        rubricId: group.rubricId,
        rubricVersion: group.rubricVersion,
        n: values.length,
        mean: mean(values),
        meanScore: mean(group.scores),
        meanMax: mean(group.maxima),
        recentTwoMean: recent.length === 2 ? mean(recent) : null,
        previousTwoMean: previous.length === 2 ? mean(previous) : null,
        recentTwoChange: recent.length === 2 && previous.length === 2 ? mean(recent) - mean(previous) : null
      };
    }).sort(function (a, b) {
      return a.rubricId.localeCompare(b.rubricId) || a.rubricVersion.localeCompare(b.rubricVersion) || a.key.localeCompare(b.key);
    });
  }

  function itemIssueAggregation(records, scope) {
    var byItem = Object.create(null);
    records.slice().sort(function (a, b) {
      return a.assessedAt.localeCompare(b.assessedAt) || a.id.localeCompare(b.id);
    }).forEach(function (record) {
      record.items.forEach(function (item) {
        if (!item.issues || !item.issues.length) return;
        var groupKey = [record.rubricId, record.rubricVersion, item.key].join('\u0001');
        if (!byItem[groupKey]) {
          byItem[groupKey] = {
            key: item.key, name: item.name, rubricId: record.rubricId, rubricVersion: record.rubricVersion,
            subDimensions: Object.create(null), timeline: [], studentSet: Object.create(null), recordSet: Object.create(null)
          };
        }
        var group = byItem[groupKey];
        group.recordSet[record.id] = true;
        if (scope === 'class' && record.studentId) group.studentSet[record.studentId] = true;
        item.issues.forEach(function (issue) {
          var subKey = issue.subKey || '_';
          if (!group.subDimensions[subKey]) {
            group.subDimensions[subKey] = {
              subKey: issue.subKey || '', subName: issue.subName || issue.subKey || '未分类',
              count: 0, severity: Object.create(null), firstAt: record.assessedAt, lastAt: record.assessedAt
            };
          }
          var sub = group.subDimensions[subKey];
          sub.count += 1;
          var sev = issue.severity || '未标注';
          sub.severity[sev] = (sub.severity[sev] || 0) + 1;
          if (record.assessedAt < sub.firstAt) sub.firstAt = record.assessedAt;
          if (record.assessedAt > sub.lastAt) sub.lastAt = record.assessedAt;
          group.timeline.push({
            recordId: record.id, studentId: record.studentId, taskId: record.taskId, taskTitle: record.taskTitle,
            assessedAt: record.assessedAt, itemKey: item.key, itemName: item.name,
            subKey: issue.subKey || '', subName: issue.subName || '',
            severity: issue.severity || '', location: issue.location || '', description: issue.description || '',
            evidence: issue.evidence || '', suggestion: issue.suggestion || '',
            score: item.score, max: item.max, scoreRate: scoreRate(item.score, item.max),
            rubricId: record.rubricId, rubricVersion: record.rubricVersion
          });
        });
      });
    });
    return Object.keys(byItem).map(function (groupKey) {
      var group = byItem[groupKey];
      var subDimensions = Object.keys(group.subDimensions).map(function (subKey) {
        var sub = group.subDimensions[subKey];
        return {
          subKey: sub.subKey, subName: sub.subName, count: sub.count,
          severity: Object.keys(sub.severity).map(function (sev) { return { label: sev, count: sub.severity[sev] }; })
            .sort(function (a, b) { return b.count - a.count; }),
          firstAt: sub.firstAt, lastAt: sub.lastAt
        };
      }).sort(function (a, b) { return b.count - a.count || a.subName.localeCompare(b.subName, 'zh-CN'); });
      return {
        key: group.key, name: group.name, rubricId: group.rubricId, rubricVersion: group.rubricVersion,
        issueCount: group.timeline.length,
        recordCount: Object.keys(group.recordSet).length,
        studentCount: scope === 'class' ? Object.keys(group.studentSet).length : null,
        subDimensions: subDimensions,
        timeline: group.timeline.slice().reverse()
      };
    }).sort(function (a, b) {
      return a.rubricId.localeCompare(b.rubricId) || a.rubricVersion.localeCompare(b.rubricVersion) || a.key.localeCompare(b.key);
    });
  }

  function mergeItemDetails(itemStats, issueAgg) {
    var issueMap = Object.create(null);
    issueAgg.forEach(function (entry) {
      issueMap[[entry.rubricId, entry.rubricVersion, entry.key].join('\u0001')] = entry;
    });
    return itemStats.map(function (stat) {
      var issue = issueMap[[stat.rubricId, stat.rubricVersion, stat.key].join('\u0001')];
      return Object.assign({}, stat, {
        issueCount: issue ? issue.issueCount : 0,
        recordCount: issue ? issue.recordCount : 0,
        studentCount: issue ? issue.studentCount : null,
        subDimensions: issue ? issue.subDimensions : [],
        timeline: issue ? issue.timeline : []
      });
    });
  }

  function taskStatistics(records) {
    var groups = Object.create(null);
    records.forEach(function (record) {
      var date = record.assessedAt.slice(0, 10);
      var key = [record.taskId, date, record.rubricId, record.rubricVersion].join('\u0001');
      if (!groups[key]) {
        groups[key] = {
          taskId: record.taskId,
          taskTitle: record.taskTitle,
          date: date,
          rubricId: record.rubricId,
          rubricVersion: record.rubricVersion,
          values: []
        };
      }
      groups[key].values.push(record.scoreRate);
    });
    return Object.keys(groups).map(function (key) {
      var group = groups[key];
      return {
        taskId: group.taskId,
        taskTitle: group.taskTitle,
        date: group.date,
        rubricId: group.rubricId,
        rubricVersion: group.rubricVersion,
        n: group.values.length,
        mean: mean(group.values)
      };
    }).sort(function (a, b) {
      return a.date.localeCompare(b.date) || a.taskTitle.localeCompare(b.taskTitle, 'zh-CN') || a.taskId.localeCompare(b.taskId);
    });
  }

  function distribution(records) {
    var bins = [
      { label: '0–<60%', min: 0, max: 0.6, n: 0 },
      { label: '60–<70%', min: 0.6, max: 0.7, n: 0 },
      { label: '70–<80%', min: 0.7, max: 0.8, n: 0 },
      { label: '80–<90%', min: 0.8, max: 0.9, n: 0 },
      { label: '90–100%', min: 0.9, max: 1.0000001, n: 0 }
    ];
    records.forEach(function (record) {
      for (var i = 0; i < bins.length; i += 1) {
        if (record.scoreRate >= bins[i].min && record.scoreRate < bins[i].max) {
          bins[i].n += 1;
          break;
        }
      }
    });
    return bins.map(function (bin) { return { label: bin.label, n: bin.n }; });
  }

  function studentSummary(student, records) {
    var ordered = records.slice().sort(function (a, b) {
      return a.assessedAt.localeCompare(b.assessedAt) || a.id.localeCompare(b.id);
    });
    var values = ordered.map(function (record) { return record.scoreRate; });
    return {
      id: student.id,
      studentNo: student.studentNo,
      name: student.name,
      externalId: student.externalId,
      demo: student.demo,
      recordCount: records.length,
      stats: summarize(values),
      mean: mean(values),
      median: median(values),
      sampleStdDev: sampleStdDev(values),
      recentScoreRate: ordered.length ? ordered[ordered.length - 1].scoreRate : null,
      latestAt: ordered.length ? ordered[ordered.length - 1].assessedAt : null
    };
  }

  /* ============================================================
     班级报告 PDF（本地生成，不依赖 CDN / 第三方库）
     - Canvas 按 A4 排版（2 倍分辨率）→ JPEG → 最小 PDF 封装
     - 内容全部来自已批改记录与前端统计结果，不经过任何服务器
     ============================================================ */

  var REPORT_PAGE_W = 1240;
  var REPORT_PAGE_H = 1754;
  var REPORT_PDF_W = 595.28;
  var REPORT_PDF_H = 841.89;
  var REPORT_MARGIN = 88;
  var REPORT_CONTENT_W = REPORT_PAGE_W - REPORT_MARGIN * 2;
  var REPORT_FONT = '"Microsoft YaHei","PingFang SC","Noto Sans CJK SC","Hiragino Sans GB",sans-serif';
  var REPORT_COLOR = {
    green: '#18794e',
    dark: '#0d5a38',
    soft: '#eaf6ef',
    line: '#dce6df',
    text: '#18352a',
    muted: '#61756c',
    warn: '#a33327'
  };

  function reportPad2(value) {
    return (value < 10 ? '0' : '') + value;
  }

  function reportPercent(value) {
    return finite(value) ? (value * 100).toFixed(1) + '%' : '—';
  }

  function reportDateTime(value) {
    if (!value) return '—';
    var date = new Date(value);
    if (!Number.isFinite(date.getTime())) return '—';
    return date.toLocaleString('zh-CN', { hour12: false });
  }

  function reportRoundRect(ctx, x, y, width, height, radius) {
    var r = Math.max(0, Math.min(radius, width / 2, height / 2));
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + width - r, y);
    ctx.quadraticCurveTo(x + width, y, x + width, y + r);
    ctx.lineTo(x + width, y + height - r);
    ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
    ctx.lineTo(x + r, y + height);
    ctx.quadraticCurveTo(x, y + height, x, y + height - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }

  function reportCanvasToJpeg(canvas) {
    var dataUrl = canvas.toDataURL('image/jpeg', 0.9);
    var base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
    var binary = atob(base64);
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return { bytes: bytes, width: canvas.width, height: canvas.height };
  }

  function buildPdfFromJpegPages(jpegs) {
    var chunks = [];
    var total = 0;
    var offsets = [];
    function push(bytes) {
      chunks.push(bytes);
      total += bytes.length;
    }
    function pushAscii(text) {
      var bytes = new Uint8Array(text.length);
      for (var i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i) & 0xff;
      push(bytes);
    }
    function beginObject(id) {
      offsets[id] = total;
      pushAscii(id + ' 0 obj\n');
    }
    function endObject() {
      pushAscii('endobj\n');
    }

    var pageCount = jpegs.length;
    var firstPageId = 3;
    var kids = [];
    for (var i = 0; i < pageCount; i += 1) kids.push((firstPageId + i * 3) + ' 0 R');

    pushAscii('%PDF-1.4\n');
    push(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

    beginObject(1);
    pushAscii('<< /Type /Catalog /Pages 2 0 R >>\n');
    endObject();

    beginObject(2);
    pushAscii('<< /Type /Pages /Kids [' + kids.join(' ') + '] /Count ' + pageCount + ' >>\n');
    endObject();

    jpegs.forEach(function (jpeg, index) {
      var pageId = firstPageId + index * 3;
      var contentId = pageId + 1;
      var imageId = pageId + 2;
      var content = 'q\n' + REPORT_PDF_W + ' 0 0 ' + REPORT_PDF_H + ' 0 0 cm\n/Im0 Do\nQ\n';

      beginObject(pageId);
      pushAscii('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + REPORT_PDF_W + ' ' + REPORT_PDF_H + '] ' +
        '/Resources << /XObject << /Im0 ' + imageId + ' 0 R >> >> /Contents ' + contentId + ' 0 R >>\n');
      endObject();

      beginObject(contentId);
      pushAscii('<< /Length ' + content.length + ' >>\nstream\n');
      pushAscii(content);
      pushAscii('endstream\n');
      endObject();

      beginObject(imageId);
      pushAscii('<< /Type /XObject /Subtype /Image /Width ' + jpeg.width + ' /Height ' + jpeg.height +
        ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ' + jpeg.bytes.length + ' >>\nstream\n');
      push(jpeg.bytes);
      pushAscii('\nendstream\n');
      endObject();
    });

    var xrefOffset = total;
    var objectCount = 2 + pageCount * 3;
    pushAscii('xref\n0 ' + (objectCount + 1) + '\n');
    pushAscii('0000000000 65535 f \n');
    for (var id = 1; id <= objectCount; id += 1) {
      var offset = String(offsets[id] || 0);
      while (offset.length < 10) offset = '0' + offset;
      pushAscii(offset + ' 00000 n \n');
    }
    pushAscii('trailer\n<< /Size ' + (objectCount + 1) + ' /Root 1 0 R >>\nstartxref\n' + xrefOffset + '\n%%EOF\n');

    return new Blob(chunks, { type: 'application/pdf' });
  }

  function buildClassReportPdf(analytics) {
    if (typeof document === 'undefined') fail('BROWSER_REQUIRED', '班级报告只能在浏览器中生成');
    var summary = analytics.summary || {};
    var scoreStats = summary.scoreRate || {};
    var students = (analytics.students || []).slice();
    var items = analytics.itemStats || [];
    var itemDetails = analytics.itemDetails || [];
    var trend = analytics.taskTrend || [];
    var dist = analytics.distribution || [];
    var className = analytics.class && analytics.class.name ? analytics.class.name : '班级';

    var pages = [];
    var ctx = null;
    var pageNo = 0;
    var cursor = 0;

    function setFont(size, weight) {
      ctx.font = (weight || '400') + ' ' + size + 'px ' + REPORT_FONT;
    }

    function startPage() {
      var canvas = document.createElement('canvas');
      canvas.width = REPORT_PAGE_W;
      canvas.height = REPORT_PAGE_H;
      ctx = canvas.getContext('2d');
      ctx.textBaseline = 'top';
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, REPORT_PAGE_W, REPORT_PAGE_H);
      pageNo += 1;
      setFont(19, '400');
      ctx.fillStyle = REPORT_COLOR.muted;
      ctx.textAlign = 'left';
      ctx.fillText('写作数据分析 · 班级报告', REPORT_MARGIN, 36);
      ctx.textAlign = 'right';
      ctx.fillText(className, REPORT_PAGE_W - REPORT_MARGIN, 36);
      ctx.textAlign = 'left';
      ctx.strokeStyle = REPORT_COLOR.line;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(REPORT_MARGIN, 72);
      ctx.lineTo(REPORT_PAGE_W - REPORT_MARGIN, 72);
      ctx.stroke();
      cursor = 108;
      pages.push(canvas);
    }

    function finishPage() {
      if (!ctx) return;
      ctx.strokeStyle = REPORT_COLOR.line;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(REPORT_MARGIN, REPORT_PAGE_H - 90);
      ctx.lineTo(REPORT_PAGE_W - REPORT_MARGIN, REPORT_PAGE_H - 90);
      ctx.stroke();
      setFont(18, '400');
      ctx.fillStyle = REPORT_COLOR.muted;
      ctx.textAlign = 'left';
      ctx.fillText('本报告由插件在本地生成，未上传任何数据', REPORT_MARGIN, REPORT_PAGE_H - 66);
      ctx.textAlign = 'right';
      ctx.fillText('第 ' + pageNo + ' 页', REPORT_PAGE_W - REPORT_MARGIN, REPORT_PAGE_H - 66);
      ctx.textAlign = 'left';
    }

    function ensure(height) {
      if (cursor + height > REPORT_PAGE_H - 120) {
        finishPage();
        startPage();
      }
    }

    function wrapLines(text, maxWidth) {
      var lines = [];
      String(text === null || text === undefined ? '' : text).split(/\r?\n/).forEach(function (segment) {
        if (!segment) {
          lines.push('');
          return;
        }
        var line = '';
        for (var i = 0; i < segment.length; i += 1) {
          var next = line + segment.charAt(i);
          if (line && ctx.measureText(next).width > maxWidth) {
            lines.push(line);
            line = segment.charAt(i);
          } else {
            line = next;
          }
        }
        if (line) lines.push(line);
      });
      return lines.length ? lines : [''];
    }

    function paragraph(text, opts) {
      opts = opts || {};
      var size = opts.size || 22;
      var weight = opts.weight || '400';
      var color = opts.color || REPORT_COLOR.text;
      var lineHeight = opts.lineHeight || Math.round(size * 1.65);
      var x = opts.x === undefined ? REPORT_MARGIN : opts.x;
      var maxWidth = opts.maxWidth || REPORT_CONTENT_W;
      setFont(size, weight);
      wrapLines(text, maxWidth).forEach(function (line) {
        ensure(lineHeight);
        setFont(size, weight);
        ctx.fillStyle = color;
        ctx.textAlign = 'left';
        ctx.fillText(line, x, cursor);
        cursor += lineHeight;
      });
    }

    function sectionTitle(title, hint) {
      ensure(100);
      cursor += 8;
      setFont(27, '700');
      ctx.fillStyle = REPORT_COLOR.dark;
      ctx.textAlign = 'left';
      ctx.fillText(title, REPORT_MARGIN, cursor);
      if (hint) {
        setFont(18, '400');
        ctx.fillStyle = REPORT_COLOR.muted;
        ctx.textAlign = 'right';
        ctx.fillText(hint, REPORT_PAGE_W - REPORT_MARGIN, cursor + 8);
        ctx.textAlign = 'left';
      }
      cursor += 40;
      ctx.strokeStyle = REPORT_COLOR.line;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(REPORT_MARGIN, cursor);
      ctx.lineTo(REPORT_PAGE_W - REPORT_MARGIN, cursor);
      ctx.stroke();
      cursor += 20;
    }

    function emptyNote(text) {
      ensure(96);
      reportRoundRect(ctx, REPORT_MARGIN, cursor, REPORT_CONTENT_W, 76, 10);
      ctx.fillStyle = '#f7faf8';
      ctx.fill();
      setFont(20, '400');
      ctx.fillStyle = REPORT_COLOR.muted;
      ctx.textAlign = 'left';
      ctx.fillText(text, REPORT_MARGIN + 20, cursor + 26);
      cursor += 96;
    }

    function drawCover() {
      ensure(290);
      setFont(46, '700');
      ctx.fillStyle = REPORT_COLOR.dark;
      ctx.fillText('班级写作分析报告', REPORT_MARGIN, cursor);
      cursor += 64;
      setFont(30, '700');
      ctx.fillStyle = REPORT_COLOR.green;
      ctx.fillText(className, REPORT_MARGIN, cursor);
      cursor += 46;
      setFont(20, '400');
      ctx.fillStyle = REPORT_COLOR.muted;
      ctx.fillText('生成时间：' + reportDateTime(new Date().toISOString()) +
        '　·　有效批改记录 ' + (summary.recordCount || 0) + ' 条' +
        '　·　覆盖 ' + (summary.coveredStudentCount || 0) + ' / ' + (summary.studentCount || 0) + ' 名学生',
        REPORT_MARGIN, cursor);
      cursor += 40;
      if (summary.demoRecordCount) {
        setFont(19, '400');
        ctx.fillStyle = REPORT_COLOR.warn;
        ctx.fillText('注意：本班包含 ' + summary.demoRecordCount + ' 条 demo 演示记录，请勿作为真实数据使用。', REPORT_MARGIN, cursor);
        cursor += 34;
      }
      cursor += 8;
    }

    function drawKpis() {
      var entries = [
        ['学生数', String(summary.studentCount || 0)],
        ['有记录学生', String(summary.coveredStudentCount || 0)],
        ['有效批改记录', String(summary.recordCount || 0)],
        ['得分率样本 n', String(scoreStats.n || 0)],
        ['平均得分率', reportPercent(scoreStats.mean)],
        ['中位数', reportPercent(scoreStats.median)],
        ['样本标准差', reportPercent(scoreStats.sampleStdDev)],
        ['得分率范围', reportPercent(scoreStats.min) + ' – ' + reportPercent(scoreStats.max)]
      ];
      var cols = 4;
      var gap = 18;
      var cardW = (REPORT_CONTENT_W - gap * (cols - 1)) / cols;
      var cardH = 112;
      var rows = Math.ceil(entries.length / cols);
      ensure(rows * (cardH + gap) + 10);
      entries.forEach(function (entry, index) {
        var col = index % cols;
        var row = Math.floor(index / cols);
        var x = REPORT_MARGIN + col * (cardW + gap);
        var y = cursor + row * (cardH + gap);
        reportRoundRect(ctx, x, y, cardW, cardH, 12);
        ctx.fillStyle = '#fbfdfb';
        ctx.fill();
        ctx.strokeStyle = REPORT_COLOR.line;
        ctx.lineWidth = 2;
        ctx.stroke();
        setFont(19, '400');
        ctx.fillStyle = REPORT_COLOR.muted;
        ctx.textAlign = 'left';
        ctx.fillText(entry[0], x + 18, y + 18);
        setFont(29, '700');
        ctx.fillStyle = REPORT_COLOR.dark;
        ctx.fillText(entry[1], x + 18, y + 52);
      });
      cursor += rows * (cardH + gap) + 10;
    }

    function drawDistribution() {
      var height = 320;
      ensure(height);
      var plotTop = cursor + 12;
      var plotBottom = plotTop + 226;
      var left = REPORT_MARGIN + 62;
      var right = REPORT_PAGE_W - REPORT_MARGIN - 12;
      var max = 1;
      dist.forEach(function (item) { if (item.n > max) max = item.n; });
      setFont(17, '400');
      for (var step = 0; step <= 4; step += 1) {
        var ratio = step / 4;
        var gridY = plotBottom - ratio * 226;
        ctx.strokeStyle = step === 0 ? '#c8d8ce' : REPORT_COLOR.line;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(left, gridY);
        ctx.lineTo(right, gridY);
        ctx.stroke();
        ctx.fillStyle = REPORT_COLOR.muted;
        ctx.textAlign = 'right';
        ctx.fillText(String(Math.round(max * ratio)), left - 12, gridY - 9);
      }
      var slot = dist.length ? (right - left) / dist.length : 0;
      var barW = Math.min(84, slot * 0.52);
      dist.forEach(function (item, index) {
        var center = left + slot * index + slot / 2;
        var barH = max ? item.n / max * 226 : 0;
        if (barH > 0) {
          reportRoundRect(ctx, center - barW / 2, plotBottom - barH, barW, barH, 6);
          ctx.fillStyle = REPORT_COLOR.green;
          ctx.fill();
          setFont(18, '700');
          ctx.fillStyle = REPORT_COLOR.dark;
          ctx.textAlign = 'center';
          ctx.fillText(String(item.n), center, plotBottom - barH - 26);
        }
        setFont(18, '400');
        ctx.fillStyle = REPORT_COLOR.muted;
        ctx.textAlign = 'center';
        ctx.fillText(item.label, center, plotBottom + 14);
      });
      ctx.textAlign = 'left';
      cursor = plotBottom + 68;
    }

    function drawTrend() {
      var height = 320;
      ensure(height);
      var plotTop = cursor + 12;
      var plotBottom = plotTop + 226;
      var left = REPORT_MARGIN + 62;
      var right = REPORT_PAGE_W - REPORT_MARGIN - 12;
      setFont(17, '400');
      [0, 0.25, 0.5, 0.75, 1].forEach(function (ratio) {
        var gridY = plotBottom - ratio * 226;
        ctx.strokeStyle = ratio === 0 ? '#c8d8ce' : REPORT_COLOR.line;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(left, gridY);
        ctx.lineTo(right, gridY);
        ctx.stroke();
        ctx.fillStyle = REPORT_COLOR.muted;
        ctx.textAlign = 'right';
        ctx.fillText(Math.round(ratio * 100) + '%', left - 12, gridY - 9);
      });
      var count = trend.length;
      var stepX = count > 1 ? (right - left) / (count - 1) : 0;
      var coords = trend.map(function (point, index) {
        var value = finite(point.mean) ? Math.max(0, Math.min(1, point.mean)) : 0;
        return {
          x: count > 1 ? left + stepX * index : (left + right) / 2,
          y: plotBottom - value * 226,
          point: point
        };
      });
      if (coords.length > 1) {
        ctx.strokeStyle = REPORT_COLOR.green;
        ctx.lineWidth = 3.5;
        ctx.beginPath();
        coords.forEach(function (coord, index) {
          if (index === 0) ctx.moveTo(coord.x, coord.y);
          else ctx.lineTo(coord.x, coord.y);
        });
        ctx.stroke();
      }
      coords.forEach(function (coord) {
        ctx.beginPath();
        ctx.arc(coord.x, coord.y, 6, 0, Math.PI * 2);
        ctx.fillStyle = '#ffffff';
        ctx.fill();
        ctx.strokeStyle = REPORT_COLOR.green;
        ctx.lineWidth = 3;
        ctx.stroke();
      });
      var labelEvery = Math.max(1, Math.ceil(count / 7));
      setFont(16, '400');
      ctx.fillStyle = REPORT_COLOR.muted;
      ctx.textAlign = 'center';
      coords.forEach(function (coord, index) {
        if (index % labelEvery !== 0 && index !== coords.length - 1) return;
        ctx.fillText(String(coord.point.date || '').slice(5), coord.x, plotBottom + 14);
      });
      ctx.textAlign = 'left';
      cursor = plotBottom + 68;
    }

    function drawItemBars() {
      var labelW = 288;
      var barX = REPORT_MARGIN + labelW;
      var barMaxW = 430;
      var pctX = barX + barMaxW + 22;
      var rowH = 62;
      items.forEach(function (item) {
        ensure(rowH + 4);
        var value = finite(item.mean) ? Math.max(0, Math.min(1, item.mean)) : 0;
        setFont(21, '600');
        ctx.fillStyle = REPORT_COLOR.text;
        ctx.textAlign = 'left';
        ctx.fillText(item.name || item.key, REPORT_MARGIN, cursor + 4);
        setFont(16, '400');
        ctx.fillStyle = REPORT_COLOR.muted;
        ctx.fillText('n=' + item.n + (item.rubricVersion ? ' · ' + item.rubricVersion : ''), REPORT_MARGIN, cursor + 32);
        reportRoundRect(ctx, barX, cursor + 12, barMaxW, 22, 11);
        ctx.fillStyle = '#edf2ef';
        ctx.fill();
        if (value > 0) {
          reportRoundRect(ctx, barX, cursor + 12, Math.max(barMaxW * value, 8), 22, 11);
          ctx.fillStyle = REPORT_COLOR.green;
          ctx.fill();
        }
        setFont(21, '700');
        ctx.fillStyle = REPORT_COLOR.dark;
        ctx.textAlign = 'left';
        ctx.fillText(reportPercent(item.mean), pctX, cursor + 10);
        if (item.issueCount) {
          setFont(17, '400');
          ctx.fillStyle = REPORT_COLOR.warn;
          ctx.textAlign = 'right';
          ctx.fillText('问题 ' + item.issueCount, REPORT_PAGE_W - REPORT_MARGIN, cursor + 14);
          ctx.textAlign = 'left';
        }
        ctx.strokeStyle = '#eef4f0';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(REPORT_MARGIN, cursor + rowH - 6);
        ctx.lineTo(REPORT_PAGE_W - REPORT_MARGIN, cursor + rowH - 6);
        ctx.stroke();
        cursor += rowH;
      });
      cursor += 6;
    }

    function drawIssues() {
      var rows = [];
      itemDetails.forEach(function (item) {
        (item.subDimensions || []).forEach(function (sub) {
          rows.push({
            item: item.name || item.key,
            sub: sub.subName || sub.subKey || '未分类',
            count: sub.count
          });
        });
      });
      rows.sort(function (a, b) {
        return b.count - a.count || a.item.localeCompare(b.item, 'zh-CN');
      });
      rows = rows.slice(0, 10);
      if (!rows.length) {
        emptyNote('暂无结构化问题明细：使用 AI 批改或在导入时提供 issues 字段后，可在此汇总班级共性问题。');
        return;
      }
      var headerH = 46;
      var rowH = 42;
      ensure(headerH + rowH * Math.min(rows.length, 4));
      ctx.fillStyle = REPORT_COLOR.soft;
      ctx.fillRect(REPORT_MARGIN, cursor, REPORT_CONTENT_W, headerH);
      setFont(18, '700');
      ctx.fillStyle = REPORT_COLOR.dark;
      ctx.textAlign = 'left';
      ctx.fillText('量规条目', REPORT_MARGIN + 14, cursor + 13);
      ctx.fillText('典型问题', REPORT_MARGIN + 250, cursor + 13);
      ctx.textAlign = 'right';
      ctx.fillText('出现次数', REPORT_PAGE_W - REPORT_MARGIN - 14, cursor + 13);
      ctx.textAlign = 'left';
      cursor += headerH;
      rows.forEach(function (row) {
        var pageBefore = pageNo;
        ensure(rowH);
        if (pageNo !== pageBefore) {
          ctx.fillStyle = REPORT_COLOR.soft;
          ctx.fillRect(REPORT_MARGIN, cursor, REPORT_CONTENT_W, headerH);
          setFont(18, '700');
          ctx.fillStyle = REPORT_COLOR.dark;
          ctx.textAlign = 'left';
          ctx.fillText('量规条目', REPORT_MARGIN + 14, cursor + 13);
          ctx.fillText('典型问题', REPORT_MARGIN + 250, cursor + 13);
          ctx.textAlign = 'right';
          ctx.fillText('出现次数', REPORT_PAGE_W - REPORT_MARGIN - 14, cursor + 13);
          ctx.textAlign = 'left';
          cursor += headerH;
        }
        setFont(19, '600');
        ctx.fillStyle = REPORT_COLOR.text;
        ctx.textAlign = 'left';
        ctx.fillText(row.item, REPORT_MARGIN + 14, cursor + 9);
        setFont(19, '400');
        ctx.fillText(row.sub, REPORT_MARGIN + 250, cursor + 9);
        setFont(19, '700');
        ctx.fillStyle = REPORT_COLOR.dark;
        ctx.textAlign = 'right';
        ctx.fillText(String(row.count), REPORT_PAGE_W - REPORT_MARGIN - 14, cursor + 9);
        ctx.textAlign = 'left';
        ctx.strokeStyle = '#eef4f0';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(REPORT_MARGIN, cursor + rowH - 1);
        ctx.lineTo(REPORT_PAGE_W - REPORT_MARGIN, cursor + rowH - 1);
        ctx.stroke();
        cursor += rowH;
      });
      cursor += 6;
    }

    function drawStudentTable() {
      var headers = ['学号', '姓名', '记录数', '最近得分率', '个人均值', '中位数', '样本标准差'];
      var widths = [100, 210, 110, 180, 160, 150, 154];
      var rowH = 48;
      var headH = 52;
      var sorted = students.slice().sort(function (a, b) {
        return String(a.studentNo || '').localeCompare(String(b.studentNo || ''), 'zh-CN', { numeric: true });
      });
      function drawHead() {
        ensure(headH);
        ctx.fillStyle = REPORT_COLOR.soft;
        ctx.fillRect(REPORT_MARGIN, cursor, REPORT_CONTENT_W, headH);
        setFont(18, '700');
        ctx.fillStyle = REPORT_COLOR.dark;
        ctx.textAlign = 'left';
        var x = REPORT_MARGIN;
        headers.forEach(function (header, index) {
          ctx.fillText(header, x + 12, cursor + 15);
          x += widths[index];
        });
        cursor += headH;
      }
      if (!sorted.length) {
        emptyNote('本班暂无学生，请先添加学生后再导出报告。');
        return;
      }
      drawHead();
      sorted.forEach(function (student) {
        var pageBefore = pageNo;
        ensure(rowH);
        if (pageNo !== pageBefore) drawHead();
        var values = [
          student.studentNo || '—',
          student.name || '—',
          String(student.recordCount || 0),
          reportPercent(student.recentScoreRate),
          reportPercent(student.mean),
          reportPercent(student.median),
          reportPercent(student.sampleStdDev)
        ];
        var x = REPORT_MARGIN;
        values.forEach(function (value, index) {
          setFont(19, index === 1 ? '600' : '400');
          ctx.fillStyle = REPORT_COLOR.text;
          ctx.textAlign = 'left';
          ctx.fillText(value, x + 12, cursor + 13);
          x += widths[index];
        });
        ctx.strokeStyle = '#eef4f0';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(REPORT_MARGIN, cursor + rowH - 1);
        ctx.lineTo(REPORT_PAGE_W - REPORT_MARGIN, cursor + rowH - 1);
        ctx.stroke();
        cursor += rowH;
      });
      cursor += 8;
    }

    startPage();
    drawCover();
    drawKpis();
    sectionTitle('得分率分布', '共 ' + (summary.recordCount || 0) + ' 条记录');
    if (summary.recordCount) drawDistribution();
    else emptyNote('本班暂无批改记录，图表将在录入记录后生成。');
    if (trend.length) {
      sectionTitle('按任务 / 日期的得分率均值', trend.length + ' 个任务批次');
      drawTrend();
    }
    if (items.length) {
      sectionTitle('量规条目平均得分率', '按条目汇总记录');
      drawItemBars();
    }
    sectionTitle('班级共性问题（按出现次数）', '来自条目问题明细');
    drawIssues();
    sectionTitle('学生明细', students.length + ' 人');
    drawStudentTable();
    paragraph('说明：得分率 = 条目得分之和 ÷ 满分之和；所有统计均由插件前端根据已批改记录计算。', {
      size: 18,
      color: REPORT_COLOR.muted,
      lineHeight: 30
    });
    finishPage();

    var jpegs = pages.map(function (page) { return reportCanvasToJpeg(page); });
    var blob = buildPdfFromJpegPages(jpegs);
    var safeName = String(className).replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40) || '班级';
    var now = new Date();
    var stamp = [now.getFullYear(), reportPad2(now.getMonth() + 1), reportPad2(now.getDate())].join('-');
    return {
      blob: blob,
      fileName: '班级报告-' + safeName + '-' + stamp + '.pdf',
      pageCount: pages.length
    };
  }

  async function mount(options) {
    options = options || {};
    if (typeof window === 'undefined' || typeof document === 'undefined') {
      fail('BROWSER_REQUIRED', 'mount 只能在浏览器或 WebView 中调用');
    }
    if (!options.mount || typeof options.mount.appendChild !== 'function') {
      fail('VALIDATION_ERROR', 'mount(options) 需要有效的 mount DOM 元素');
    }
    var namespace = typeof options.namespace === 'string' && options.namespace.trim() ? options.namespace.trim() : 'writing-analytics';
    if (namespace.length > 100 || /[\u0000-\u001f]/.test(namespace)) {
      fail('VALIDATION_ERROR', 'namespace 无效');
    }
    var metaKey = 'writing-analytics:' + namespace + ':meta';
    var classPrefix = 'writing-analytics:' + namespace + ':class:';
    var host = options.mount;
    var rootElement = document.createElement('div');
    rootElement.className = 'wa-root';
    var destroyed = false;
    var unlocked = false;
    var needsSetup = false;
    var inactivityTimer = null;
    var writeQueue = Promise.resolve();
    var renderToken = 0;
    var selectedTab = 'ai';
    var state = { classId: null, studentId: null, search: '', sort: 'studentNo', direction: 'asc', page: 1, pageSize: 15 };
    var storage;

    injectStyle();
    host.appendChild(rootElement);

    if (options.storage) {
      ['getItem', 'setItem', 'removeItem'].forEach(function (method) {
        if (typeof options.storage[method] !== 'function') fail('VALIDATION_ERROR', 'storage.' + method + ' 必须是函数');
      });
      storage = options.storage;
    } else {
      storage = {
        getItem: function (key) { return window.localStorage.getItem(key); },
        setItem: function (key, value) { window.localStorage.setItem(key, value); },
        removeItem: function (key) { window.localStorage.removeItem(key); }
      };
    }

    async function storageGet(key) {
      return await Promise.resolve(storage.getItem(key));
    }

    async function storageSet(key, value) {
      return await Promise.resolve(storage.setItem(key, value));
    }

    async function storageRemove(key) {
      return await Promise.resolve(storage.removeItem(key));
    }

    async function readJSON(key, fallback) {
      var raw = await storageGet(key);
      if (raw === null || raw === undefined) return clone(fallback);
      if (typeof raw !== 'string') return clone(raw);
      try {
        return JSON.parse(raw);
      } catch (error) {
        fail('STORAGE_CORRUPT', '存储数据损坏：' + key);
      }
    }

    async function writeJSON(key, value) {
      await storageSet(key, JSON.stringify(value));
    }

    function classKey(classId) {
      return classPrefix + encodeURIComponent(classId);
    }

    var meta = await readJSON(metaKey, null);
    if (!meta) {
      meta = { schemaVersion: 1, classIds: [], auth: null };
      await writeJSON(metaKey, meta);
    }
    if (!meta || meta.schemaVersion !== 1 || !Array.isArray(meta.classIds)) {
      host.removeChild(rootElement);
      fail('STORAGE_CORRUPT', 'meta 存储结构无效');
    }

    function hasWebCrypto() {
      return !!(window.crypto && window.crypto.subtle && window.crypto.getRandomValues && typeof TextEncoder !== 'undefined');
    }

    function bytesToBase64(bytes) {
      var binary = '';
      for (var i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
      return window.btoa(binary);
    }

    function base64ToBytes(value) {
      var binary = window.atob(value);
      var bytes = new Uint8Array(binary.length);
      for (var i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      return bytes;
    }

    async function derivePassword(password, salt, iterations) {
      if (!hasWebCrypto()) fail('CRYPTO_UNAVAILABLE', '当前环境不支持 Web Crypto，无法安全设置或验证本地密码');
      var keyMaterial = await window.crypto.subtle.importKey(
        'raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']
      );
      var bits = await window.crypto.subtle.deriveBits({
        name: 'PBKDF2', salt: salt, iterations: iterations, hash: 'SHA-256'
      }, keyMaterial, 256);
      return new Uint8Array(bits);
    }

    var localProvider = {
      needsSetup: function () { return !meta.auth; },
      setPassword: async function (password, confirmation) {
        if (typeof password !== 'string' || password.length < 8) {
          fail('WEAK_PASSWORD', '本地密码至少需要 8 个字符');
        }
        if (password !== confirmation) fail('PASSWORD_MISMATCH', '两次输入的密码不一致');
        if (!hasWebCrypto()) fail('CRYPTO_UNAVAILABLE', '当前环境不支持 Web Crypto，不能降级保存明文密码');
        var salt = new Uint8Array(16);
        window.crypto.getRandomValues(salt);
        var hash = await derivePassword(password, salt, PBKDF2_ITERATIONS);
        meta.auth = {
          algorithm: 'PBKDF2-SHA-256',
          iterations: PBKDF2_ITERATIONS,
          salt: bytesToBase64(salt),
          hash: bytesToBase64(hash)
        };
        await writeJSON(metaKey, meta);
      },
      unlock: async function (password) {
        if (!meta.auth) fail('AUTH_SETUP_REQUIRED', '请先设置本地密码');
        if (typeof password !== 'string' || !password) fail('AUTH_FAILED', '请输入密码');
        var auth = meta.auth;
        if (auth.algorithm !== 'PBKDF2-SHA-256' || !auth.salt || !auth.hash || !auth.iterations) {
          fail('STORAGE_CORRUPT', '本地密码元数据无效');
        }
        var actual = await derivePassword(password, base64ToBytes(auth.salt), auth.iterations);
        var expected = base64ToBytes(auth.hash);
        var different = actual.length ^ expected.length;
        for (var i = 0; i < Math.max(actual.length, expected.length); i += 1) {
          different |= (actual[i] || 0) ^ (expected[i] || 0);
        }
        if (different) fail('AUTH_FAILED', '密码不正确');
        return true;
      },
      lock: function () { return true; }
    };
    var authProvider = options.authProvider || localProvider;
    if (typeof authProvider.unlock !== 'function') {
      host.removeChild(rootElement);
      fail('VALIDATION_ERROR', 'authProvider.unlock 必须是函数');
    }
    needsSetup = typeof authProvider.needsSetup === 'function' ? !!await Promise.resolve(authProvider.needsSetup()) : false;

    function assertActive() {
      if (destroyed) fail('DESTROYED', '实例已销毁');
    }

    function assertUnlocked() {
      assertActive();
      if (!unlocked) fail('AUTH_LOCKED', 'AUTH_LOCKED：请先解锁');
    }

    function enqueue(operation) {
      var result = writeQueue.then(operation, operation);
      writeQueue = result.catch(function () {});
      return result;
    }

    async function readBucket(classId) {
      var bucket = await readJSON(classKey(classId), null);
      if (!bucket || !bucket.class || bucket.class.id !== classId || !Array.isArray(bucket.students) || !Array.isArray(bucket.records)) {
        fail('NOT_FOUND', '班级不存在或数据无效：' + classId);
      }
      return bucket;
    }

    async function readAllBuckets() {
      var buckets = [];
      for (var i = 0; i < meta.classIds.length; i += 1) {
        buckets.push(await readBucket(meta.classIds[i]));
      }
      return buckets;
    }

    async function studentIdInUse(studentId) {
      var buckets = await readAllBuckets();
      return buckets.some(function (bucket) {
        return bucket.students.some(function (student) { return student.id === studentId; });
      });
    }

    function randomId(prefix) {
      var value;
      if (window.crypto && typeof window.crypto.randomUUID === 'function') {
        value = window.crypto.randomUUID();
      } else if (window.crypto && window.crypto.getRandomValues) {
        var bytes = new Uint8Array(16);
        window.crypto.getRandomValues(bytes);
        value = Array.prototype.map.call(bytes, function (byte) {
          return ('0' + byte.toString(16)).slice(-2);
        }).join('');
      } else {
        value = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2) + '-' + Math.random().toString(36).slice(2);
      }
      return prefix + '_' + value;
    }

    function resetInactivity() {
      if (!unlocked || destroyed) return;
      if (inactivityTimer) window.clearTimeout(inactivityTimer);
      inactivityTimer = window.setTimeout(function () {
        lock();
      }, LOCK_MINUTES * 60 * 1000);
    }

    function notifyAuth(value) {
      if (typeof options.onAuthChange === 'function') {
        try { options.onAuthChange(value); } catch (ignore) {}
      }
    }

    async function setPassword(password, confirmation) {
      assertActive();
      if (unlocked) fail('VALIDATION_ERROR', '当前已解锁，不能重新设置密码');
      var setup = authProvider.setPassword || authProvider.setup;
      if (typeof setup !== 'function') fail('VALIDATION_ERROR', '当前 authProvider 不支持密码设置');
      await Promise.resolve(setup.call(authProvider, password, confirmation));
      needsSetup = false;
      return true;
    }

    async function unlock(credentials) {
      assertActive();
      try {
        var result = await Promise.resolve(authProvider.unlock(credentials));
        if (result === false || (result && result.unlocked === false)) fail('AUTH_FAILED', '宿主鉴权未通过');
      } catch (error) {
        unlocked = false;
        await new Promise(function (resolve) { window.setTimeout(resolve, 450); });
        throw error;
      }
      unlocked = true;
      state.search = '';
      state.page = 1;
      renderShell();
      await refreshClasses(false);
      resetInactivity();
      notifyAuth(true);
      await showCurrentView();
      return api;
    }

    async function lock() {
      if (destroyed) return;
      unlocked = false;
      renderToken += 1;
      if (inactivityTimer) window.clearTimeout(inactivityTimer);
      inactivityTimer = null;
      state.search = '';
      state.studentId = null;
      rootElement.replaceChildren();
      renderAuth();
      notifyAuth(false);
      if (typeof authProvider.lock === 'function') {
        await Promise.resolve(authProvider.lock());
      }
    }

    async function addClass(input) {
      assertUnlocked();
      return enqueue(async function () {
        assertUnlocked();
        var classData = normalizeClass(Object.assign({}, input, { id: input && input.id || randomId('class') }), true);
        if (meta.classIds.indexOf(classData.id) !== -1) fail('DUPLICATE_ID', '班级 ID 已存在：' + classData.id);
        var bucket = { class: classData, students: [], records: [] };
        await writeJSON(classKey(classData.id), bucket);
        meta.classIds.push(classData.id);
        try {
          await writeJSON(metaKey, meta);
        } catch (error) {
          meta.classIds.pop();
          await storageRemove(classKey(classData.id));
          throw error;
        }
        return clone(classData);
      });
    }

    async function addStudents(classId, inputStudents) {
      assertUnlocked();
      requiredId(classId, 'classId');
      if (!Array.isArray(inputStudents) || !inputStudents.length) {
        fail('VALIDATION_ERROR', '学生名单至少包含一项');
      }
      return enqueue(async function () {
        assertUnlocked();
        var bucket = await readBucket(classId);
        var batchIds = Object.create(null);
        var batchNumbers = Object.create(null);
        bucket.students.forEach(function (student) {
          if (student.studentNo) batchNumbers[student.studentNo] = true;
        });
        var normalized = [];
        for (var i = 0; i < inputStudents.length; i += 1) {
          var input = Object.assign({}, inputStudents[i], {
            id: inputStudents[i] && inputStudents[i].id || randomId('student')
          });
          var student = normalizeStudent(input, true);
          if (batchIds[student.id] || bucket.students.some(function (item) { return item.id === student.id; })) {
            fail('DUPLICATE_ID', '学生 ID 重复：' + student.id);
          }
          if (await studentIdInUse(student.id)) fail('DUPLICATE_ID', '学生 ID 已在其他班级使用：' + student.id);
          if (student.studentNo && batchNumbers[student.studentNo]) {
            fail('DUPLICATE_STUDENT_NO', '本班学号重复：' + student.studentNo);
          }
          batchIds[student.id] = true;
          if (student.studentNo) batchNumbers[student.studentNo] = true;
          normalized.push(student);
        }
        bucket.students = bucket.students.concat(normalized);
        await writeJSON(classKey(classId), bucket);
        return clone(normalized);
      });
    }

    async function addRecord(input) {
      assertUnlocked();
      return enqueue(async function () {
        assertUnlocked();
        var record = normalizeRecord(Object.assign({}, input, { id: input && input.id || randomId('record') }), true);
        var bucket = await readBucket(record.classId);
        var student = bucket.students.find(function (item) { return item.id === record.studentId; });
        if (!student) fail('CROSS_CLASS_REFERENCE', 'studentId 不属于该 classId，已拒绝跨班或无效引用');
        var buckets = await readAllBuckets();
        buckets.forEach(function (item) {
          if (item.records.some(function (existing) { return existing.id === record.id; })) {
            fail('DUPLICATE_ID', '记录 ID 已存在：' + record.id);
          }
        });
        bucket.records.push(record);
        await writeJSON(classKey(record.classId), bucket);
        return clone(record);
      });
    }

    async function listClasses() {
      assertUnlocked();
      var buckets = await readAllBuckets();
      return buckets.map(function (bucket) {
        var result = clone(bucket.class);
        result.studentCount = bucket.students.length;
        result.recordCount = bucket.records.length;
        result.demoRecordCount = bucket.records.filter(function (record) { return record.demo; }).length;
        return result;
      });
    }

    async function listStudents(classId) {
      assertUnlocked();
      requiredId(classId, 'classId');
      var bucket = await readBucket(classId);
      return clone(bucket.students);
    }

    async function getClassAnalytics(classId) {
      assertUnlocked();
      requiredId(classId, 'classId');
      var bucket = await readBucket(classId);
      var records = bucket.records.filter(function (record) {
        return record.classId === classId && bucket.students.some(function (student) { return student.id === record.studentId; });
      });
      var students = bucket.students.map(function (student) {
        return studentSummary(student, records.filter(function (record) { return record.studentId === student.id; }));
      });
      return {
        class: clone(bucket.class),
        summary: {
          studentCount: bucket.students.length,
          coveredStudentCount: students.filter(function (student) { return student.recordCount > 0; }).length,
          uncoveredStudentCount: students.filter(function (student) { return student.recordCount === 0; }).length,
          recordCount: records.length,
          demoRecordCount: records.filter(function (record) { return record.demo; }).length,
          scoreRate: summarize(records.map(function (record) { return record.scoreRate; }))
        },
        distribution: distribution(records),
        taskTrend: taskStatistics(records),
        itemStats: itemStatistics(records),
        itemDetails: mergeItemDetails(itemStatistics(records), itemIssueAggregation(records, 'class')),
        students: students
      };
    }

    async function getStudentAnalytics(classId, studentId) {
      assertUnlocked();
      requiredId(classId, 'classId');
      requiredId(studentId, 'studentId');
      var bucket = await readBucket(classId);
      var student = bucket.students.find(function (item) { return item.id === studentId; });
      if (!student) fail('CROSS_CLASS_REFERENCE', '学生不属于该班级');
      var records = bucket.records.filter(function (record) {
        return record.classId === classId && record.studentId === studentId;
      });
      var ascending = records.slice().sort(function (a, b) {
        return a.assessedAt.localeCompare(b.assessedAt) || a.id.localeCompare(b.id);
      });
      var wordRecords = records.filter(function (record) {
        return finite(record.wordCount) && finite(record.wordRequirement) && record.wordRequirement > 0;
      });
      var met = wordRecords.filter(function (record) { return record.wordCount >= record.wordRequirement; }).length;
      var summary = studentSummary(student, records);
      return {
        class: clone(bucket.class),
        student: clone(student),
        summary: {
          recordCount: records.length,
          stats: summarize(records.map(function (record) { return record.scoreRate; })),
          recentScoreRate: summary.recentScoreRate,
          latestAt: summary.latestAt,
          wordRequirementSampleCount: wordRecords.length,
          wordRequirementMetCount: met,
          wordRequirementRate: wordRecords.length ? met / wordRecords.length : null
        },
        trend: ascending.map(function (record) {
          return {
            recordId: record.id,
            taskId: record.taskId,
            taskTitle: record.taskTitle,
            date: record.assessedAt.slice(0, 10),
            assessedAt: record.assessedAt,
            n: 1,
            mean: record.scoreRate
          };
        }),
        itemStats: itemStatistics(records),
        itemDetails: mergeItemDetails(itemStatistics(records), itemIssueAggregation(records, 'student')),
        records: clone(ascending.slice().reverse())
      };
    }

    async function deleteRecord(classId, recordId) {
      assertUnlocked();
      return enqueue(async function () {
        assertUnlocked();
        var bucket = await readBucket(requiredId(classId, 'classId'));
        requiredId(recordId, 'recordId');
        var before = bucket.records.length;
        bucket.records = bucket.records.filter(function (record) { return record.id !== recordId; });
        if (bucket.records.length === before) fail('NOT_FOUND', '记录不存在');
        await writeJSON(classKey(classId), bucket);
        return true;
      });
    }

    async function deleteStudent(classId, studentId) {
      assertUnlocked();
      return enqueue(async function () {
        assertUnlocked();
        var bucket = await readBucket(requiredId(classId, 'classId'));
        requiredId(studentId, 'studentId');
        var before = bucket.students.length;
        bucket.students = bucket.students.filter(function (student) { return student.id !== studentId; });
        if (bucket.students.length === before) fail('NOT_FOUND', '学生不存在');
        bucket.records = bucket.records.filter(function (record) { return record.studentId !== studentId; });
        await writeJSON(classKey(classId), bucket);
        return true;
      });
    }

    async function deleteClass(classId) {
      assertUnlocked();
      return enqueue(async function () {
        assertUnlocked();
        requiredId(classId, 'classId');
        var index = meta.classIds.indexOf(classId);
        if (index === -1) fail('NOT_FOUND', '班级不存在');
        var oldRaw = await storageGet(classKey(classId));
        await storageRemove(classKey(classId));
        meta.classIds.splice(index, 1);
        try {
          await writeJSON(metaKey, meta);
        } catch (error) {
          meta.classIds.splice(index, 0, classId);
          if (oldRaw !== null && oldRaw !== undefined) await storageSet(classKey(classId), oldRaw);
          throw error;
        }
        if (state.classId === classId) state.classId = null;
        return true;
      });
    }

    async function buildImportPlan(bundles, initialErrors) {
      var errors = (initialErrors || []).slice();
      var buckets = await readAllBuckets();
      var existingByClass = Object.create(null);
      var globalStudents = Object.create(null);
      var globalRecords = Object.create(null);
      buckets.forEach(function (bucket) {
        existingByClass[bucket.class.id] = bucket;
        bucket.students.forEach(function (student) { globalStudents[student.id] = { classId: bucket.class.id, student: student }; });
        bucket.records.forEach(function (record) { globalRecords[record.id] = bucket.class.id; });
      });
      var finalBuckets = Object.create(null);
      var seenClasses = Object.create(null);
      var seenStudents = Object.create(null);
      var seenRecords = Object.create(null);
      var newClassIds = [];
      var newStudentCount = 0;

      bundles.forEach(function (bundle, bundleIndex) {
        var path = '班级[' + bundleIndex + ']';
        var classData = bundle.classData;
        if (!classData || !classData.id) return;
        if (seenClasses[classData.id]) {
          errors.push({ path: path, message: '文件内班级 ID 重复：' + classData.id });
          return;
        }
        seenClasses[classData.id] = true;
        var target;
        if (existingByClass[classData.id]) {
          var existingClass = existingByClass[classData.id];
          if (existingClass.class.name !== classData.name) {
            errors.push({ path: path, message: '现有班级 ID 的名称不一致：' + classData.id });
          }
          target = clone(existingClass);
        } else {
          target = { class: clone(classData), students: [], records: [] };
          newClassIds.push(classData.id);
        }
        finalBuckets[classData.id] = target;

        bundle.students.forEach(function (student) {
          if (seenStudents[student.id]) {
            errors.push({ path: path, message: '文件内学生 ID 重复或跨班使用：' + student.id });
            return;
          }
          seenStudents[student.id] = true;
          var global = globalStudents[student.id];
          if (global) {
            if (global.classId !== classData.id) {
              errors.push({ path: path, message: '学生 ID 已属于其他班级，拒绝跨班引用：' + student.id });
              return;
            }
            ['studentNo', 'name', 'externalId'].forEach(function (field) {
              if (global.student[field] !== student[field]) {
                errors.push({ path: path, message: '现有学生 ' + student.id + ' 的 ' + field + ' 不一致' });
              }
            });
            return;
          }
          if (target.students.some(function (item) { return item.id === student.id; })) {
            errors.push({ path: path, message: '本班学生 ID 重复：' + student.id });
            return;
          }
          if (student.studentNo && target.students.some(function (item) { return item.studentNo === student.studentNo; })) {
            errors.push({ path: path, message: '本班学号重复：' + student.studentNo });
            return;
          }
          target.students.push(clone(student));
          newStudentCount += 1;
        });

        bundle.records.forEach(function (record) {
          if (seenRecords[record.id]) {
            errors.push({ path: path, message: '文件内记录 ID 重复：' + record.id });
            return;
          }
          seenRecords[record.id] = true;
          if (globalRecords[record.id]) {
            errors.push({ path: path, message: '记录 ID 已存在，拒绝重复导入：' + record.id });
            return;
          }
          if (record.classId !== classData.id) {
            errors.push({ path: path, message: '记录 classId 与所属班级不一致：' + record.id });
            return;
          }
          if (!target.students.some(function (student) { return student.id === record.studentId; })) {
            errors.push({ path: path, message: '记录 studentId 不属于该 classId：' + record.id });
            return;
          }
          target.records.push(clone(record));
        });
      });

      var recordCount = bundles.reduce(function (sum, bundle) { return sum + bundle.records.length; }, 0);
      return {
        errors: errors,
        summary: {
          classCount: bundles.length,
          newClassCount: newClassIds.length,
          newStudentCount: newStudentCount,
          recordCount: recordCount
        },
        buckets: finalBuckets,
        metaClassIds: meta.classIds.concat(newClassIds)
      };
    }

    function publicValidation(plan) {
      return { valid: !plan.errors.length, errors: clone(plan.errors), summary: clone(plan.summary) };
    }

    async function validateJSON(input) {
      assertUnlocked();
      var normalized = normalizeJSONInput(input);
      var plan = await buildImportPlan(normalized.bundles, normalized.errors);
      return publicValidation(plan);
    }

    async function validateCSV(input) {
      assertUnlocked();
      var normalized = normalizeCSVInput(input);
      var plan = await buildImportPlan(normalized.bundles, normalized.errors);
      return publicValidation(plan);
    }

    async function commitImport(normalized) {
      return enqueue(async function () {
        assertUnlocked();
        var plan = await buildImportPlan(normalized.bundles, normalized.errors);
        if (plan.errors.length) {
          fail('IMPORT_INVALID', '导入校验失败，共 ' + plan.errors.length + ' 个错误；未提交数据', plan.errors);
        }
        var written = [];
        var oldMetaRaw = await storageGet(metaKey);
        var originalClassIds = meta.classIds.slice();
        var metaWriteAttempted = false;
        try {
          var classIds = Object.keys(plan.buckets);
          for (var i = 0; i < classIds.length; i += 1) {
            var key = classKey(classIds[i]);
            var oldRaw = await storageGet(key);
            written.push({ key: key, raw: oldRaw });
            await writeJSON(key, plan.buckets[classIds[i]]);
          }
          if (plan.metaClassIds.length !== meta.classIds.length) {
            metaWriteAttempted = true;
            meta.classIds = plan.metaClassIds;
            await writeJSON(metaKey, meta);
          }
        } catch (error) {
          meta.classIds = originalClassIds;
          for (var j = written.length - 1; j >= 0; j -= 1) {
            try {
              if (written[j].raw === null || written[j].raw === undefined) await storageRemove(written[j].key);
              else await storageSet(written[j].key, written[j].raw);
            } catch (ignore) {}
          }
          if (metaWriteAttempted) {
            try {
              if (oldMetaRaw === null || oldMetaRaw === undefined) await storageRemove(metaKey);
              else await storageSet(metaKey, oldMetaRaw);
              var restoredMeta = JSON.parse(oldMetaRaw);
              meta.auth = restoredMeta.auth;
            } catch (ignore2) {}
          }
          throw error;
        }
        return clone(plan.summary);
      });
    }

    async function importJSON(input) {
      assertUnlocked();
      return commitImport(normalizeJSONInput(input));
    }

    async function importCSV(input) {
      assertUnlocked();
      return commitImport(normalizeCSVInput(input));
    }

    async function exportJSON(classId) {
      assertUnlocked();
      var buckets = await readAllBuckets();
      if (classId !== undefined && classId !== null) {
        requiredId(classId, 'classId');
        buckets = buckets.filter(function (bucket) { return bucket.class.id === classId; });
        if (!buckets.length) fail('NOT_FOUND', '班级不存在');
      }
      return JSON.stringify({
        format: 'writing-analytics',
        version: 1,
        exportedAt: new Date().toISOString(),
        classes: buckets.map(function (bucket) {
          return {
            id: bucket.class.id,
            name: bucket.class.name,
            createdAt: bucket.class.createdAt,
            demo: bucket.class.demo,
            students: clone(bucket.students),
            records: clone(bucket.records)
          };
        })
      }, null, 2);
    }

    async function exportCSV(classId) {
      assertUnlocked();
      var buckets = await readAllBuckets();
      if (classId !== undefined && classId !== null) {
        requiredId(classId, 'classId');
        buckets = buckets.filter(function (bucket) { return bucket.class.id === classId; });
        if (!buckets.length) fail('NOT_FOUND', '班级不存在');
      }
      var lines = [CSV_HEADERS.map(function (header) { return csvCell(header); }).join(',')];
      buckets.forEach(function (bucket) {
        var studentMap = Object.create(null);
        bucket.students.forEach(function (student) { studentMap[student.id] = student; });
        bucket.records.slice().sort(function (a, b) {
          return a.assessedAt.localeCompare(b.assessedAt) || a.id.localeCompare(b.id);
        }).forEach(function (record) {
          var student = studentMap[record.studentId];
          if (!student) return;
          record.items.forEach(function (item) {
            var row = [
              bucket.class.id, bucket.class.name, student.id, student.studentNo, student.name, student.externalId,
              record.id, record.taskId, record.taskTitle, record.assessedAt, record.rubricId, record.rubricVersion,
              item.key, item.name, item.score, item.max, record.wordCount, record.wordRequirement, record.demo ? 'true' : 'false',
              item.comment || '', item.issues && item.issues.length ? JSON.stringify(item.issues) : ''
            ];
            lines.push(row.map(function (value, index) {
              return csvCell(value, index === 14 || index === 15 || index === 16 || index === 17);
            }).join(','));
          });
        });
      });
      return lines.join('\r\n');
    }

    async function exportClassReportPDF(classId) {
      assertUnlocked();
      requiredId(classId, 'classId');
      var analytics = await getClassAnalytics(classId);
      return buildClassReportPdf(analytics);
    }

    async function downloadClassReport(button) {
      if (!state.classId) {
        var hint = openModal('导出班级报告');
        hint.body.appendChild(el('p', 'wa-help', '请先在顶部「班级」下拉框选择要导出报告的班级。'));
        return;
      }
      var original = button ? button.textContent : '';
      if (button) {
        button.disabled = true;
        button.textContent = '生成 PDF 中…';
      }
      try {
        var report = await exportClassReportPDF(state.classId);
        var url = URL.createObjectURL(report.blob);
        var link = document.createElement('a');
        link.href = url;
        link.download = report.fileName;
        document.body.appendChild(link);
        link.click();
        link.remove();
        window.setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
        if (button) {
          button.textContent = '已生成（' + report.pageCount + ' 页）';
          window.setTimeout(function () {
            button.textContent = original;
            button.disabled = false;
          }, 2200);
        }
      } catch (error) {
        if (button) {
          button.textContent = original;
          button.disabled = false;
        }
        var modal = openModal('导出班级报告失败');
        modal.body.appendChild(el('p', 'wa-warn', error && error.message ? error.message : String(error)));
        modal.body.appendChild(el('p', 'wa-help', '报告完全在本地生成，不会上传数据；若浏览器拦截下载，请允许下载后重试。'));
      }
    }

    async function clearDemoData() {
      assertUnlocked();
      return enqueue(async function () {
        assertUnlocked();
        var buckets = await readAllBuckets();
        var removed = { classes: 0, students: 0, records: 0 };
        for (var i = 0; i < buckets.length; i += 1) {
          var bucket = buckets[i];
          var keptRecords = bucket.records.filter(function (record) { return !record.demo; });
          removed.records += bucket.records.length - keptRecords.length;
          var realStudentIds = Object.create(null);
          keptRecords.forEach(function (record) { realStudentIds[record.studentId] = true; });
          var keptStudents = [];
          bucket.students.forEach(function (student) {
            if (!student.demo) keptStudents.push(student);
            else if (realStudentIds[student.id]) keptStudents.push(Object.assign({}, student, { demo: false }));
            else removed.students += 1;
          });
          var hasRealData = keptRecords.length > 0 || keptStudents.length > 0;
          if (bucket.class.demo && !hasRealData) {
            await storageRemove(classKey(bucket.class.id));
            meta.classIds = meta.classIds.filter(function (id) { return id !== bucket.class.id; });
            removed.classes += 1;
          } else {
            bucket.records = keptRecords;
            bucket.students = keptStudents;
            if (bucket.class.demo) bucket.class.demo = false;
            await writeJSON(classKey(bucket.class.id), bucket);
          }
        }
        await writeJSON(metaKey, meta);
        return removed;
      });
    }

    function formatPercent(value) {
      return finite(value) ? (value * 100).toFixed(1) + '%' : '—';
    }

    function formatChange(value) {
      if (!finite(value)) return '—';
      var points = value * 100;
      return (points > 0 ? '+' : '') + points.toFixed(1) + ' 个百分点';
    }

    function formatDate(value) {
      if (!value) return '—';
      var date = new Date(value);
      if (!Number.isFinite(date.getTime())) return '—';
      return date.toLocaleString('zh-CN', { hour12: false });
    }

    function el(tag, className, text) {
      var element = document.createElement(tag);
      if (className) element.className = className;
      if (text !== undefined && text !== null) element.textContent = String(text);
      return element;
    }

    function makeButton(text, className) {
      var button = el('button', className || 'wa-button', text);
      button.type = 'button';
      return button;
    }

    function svgElement(tag, attributes, text) {
      var element = document.createElementNS(SVG_NS, tag);
      if (attributes) {
        Object.keys(attributes).forEach(function (key) { element.setAttribute(key, String(attributes[key])); });
      }
      if (text !== undefined) element.textContent = String(text);
      return element;
    }

    function makeTable(headers, rows) {
      var wrap = el('div', 'wa-table-wrap');
      var table = el('table', 'wa-table');
      var thead = document.createElement('thead');
      var headRow = document.createElement('tr');
      headers.forEach(function (header) {
        headRow.appendChild(el('th', '', header));
      });
      thead.appendChild(headRow);
      table.appendChild(thead);
      var tbody = document.createElement('tbody');
      if (!rows.length) {
        var emptyRow = document.createElement('tr');
        var cell = el('td', 'wa-empty-cell', '暂无数据');
        cell.colSpan = headers.length;
        emptyRow.appendChild(cell);
        tbody.appendChild(emptyRow);
      } else {
        rows.forEach(function (cells) {
          var row = document.createElement('tr');
          cells.forEach(function (value) {
            var cell = document.createElement('td');
            if (value instanceof Node) cell.appendChild(value);
            else cell.textContent = value === null || value === undefined || value === '' ? '—' : String(value);
            row.appendChild(cell);
          });
          tbody.appendChild(row);
        });
      }
      table.appendChild(tbody);
      wrap.appendChild(table);
      return wrap;
    }

    function chartSection(title, chartNode, headers, rows) {
      var section = el('section', 'wa-panel');
      section.appendChild(el('h3', '', title));
      section.appendChild(chartNode);
      var details = el('details', 'wa-chart-data');
      details.appendChild(el('summary', '', '查看图表数据'));
      details.appendChild(makeTable(headers, rows));
      section.appendChild(details);
      return section;
    }

    function emptyChart(message) {
      return el('div', 'wa-chart-empty', message || '暂无有效样本');
    }

    function baseSVG(height) {
      return svgElement('svg', {
        viewBox: '0 0 640 ' + (height || 280),
        class: 'wa-chart',
        role: 'img',
        'aria-label': '可配合下方数据表核对'
      });
    }

    function distributionChart(data) {
      if (!data.length || data.every(function (item) { return item.n === 0; })) return emptyChart();
      var svg = baseSVG(280);
      var max = Math.max.apply(Math, data.map(function (item) { return item.n; }));
      [60, 110, 160, 210].forEach(function (y) {
        svg.appendChild(svgElement('line', { x1: 48, y1: y, x2: 625, y2: y, class: 'wa-grid-line' }));
      });
      data.forEach(function (item, index) {
        var x = 70 + index * 110;
        var height = max ? item.n / max * 160 : 0;
        var y = 220 - height;
        svg.appendChild(svgElement('rect', { x: x, y: y, width: 65, height: Math.max(height, item.n ? 2 : 0), rx: 4, class: 'wa-bar' }));
        svg.appendChild(svgElement('text', { x: x + 32.5, y: Math.max(y - 8, 18), 'text-anchor': 'middle', class: 'wa-svg-value' }, 'n=' + item.n));
        svg.appendChild(svgElement('text', { x: x + 32.5, y: 245, 'text-anchor': 'middle', class: 'wa-svg-label' }, item.label));
      });
      return svg;
    }

    function lineChart(data) {
      if (!data.length) return emptyChart();
      var svg = baseSVG(300);
      [0, 0.25, 0.5, 0.75, 1].forEach(function (rate) {
        var y = 225 - rate * 170;
        svg.appendChild(svgElement('line', { x1: 52, y1: y, x2: 625, y2: y, class: 'wa-grid-line' }));
        svg.appendChild(svgElement('text', { x: 44, y: y + 4, 'text-anchor': 'end', class: 'wa-svg-label' }, Math.round(rate * 100) + '%'));
      });
      var left = 65;
      var right = 610;
      var points = data.map(function (item, index) {
        return {
          x: data.length === 1 ? (left + right) / 2 : left + index * (right - left) / (data.length - 1),
          y: 225 - item.mean * 170,
          item: item
        };
      });
      if (points.length > 1) {
        svg.appendChild(svgElement('polyline', {
          points: points.map(function (point) { return point.x + ',' + point.y; }).join(' '),
          class: 'wa-trend-line'
        }));
      }
      var labelEvery = Math.max(1, Math.ceil(points.length / 7));
      points.forEach(function (point, index) {
        svg.appendChild(svgElement('circle', { cx: point.x, cy: point.y, r: 5, class: 'wa-trend-point' }));
        svg.appendChild(svgElement('text', { x: point.x, y: Math.max(point.y - 12, 18), 'text-anchor': 'middle', class: 'wa-svg-value' }, formatPercent(point.item.mean) + ' n=' + point.item.n));
        if (index % labelEvery === 0 || index === points.length - 1) {
          var label = point.item.date + (points.length <= 4 ? ' ' + point.item.taskTitle : '');
          if (label.length > 23) label = label.slice(0, 22) + '…';
          svg.appendChild(svgElement('text', { x: point.x, y: 252, 'text-anchor': 'middle', class: 'wa-svg-label' }, label));
        }
      });
      return svg;
    }

    function itemBarChart(data) {
      if (!data.length) return emptyChart();
      var visible = data.slice(0, 8);
      var height = 70 + visible.length * 38;
      var svg = baseSVG(height);
      visible.forEach(function (item, index) {
        var y = 34 + index * 38;
        var label = item.name + '（' + item.rubricVersion + '）';
        if (label.length > 19) label = label.slice(0, 18) + '…';
        svg.appendChild(svgElement('text', { x: 150, y: y + 13, 'text-anchor': 'end', class: 'wa-svg-label' }, label));
        svg.appendChild(svgElement('rect', { x: 165, y: y, width: 350, height: 19, rx: 4, class: 'wa-bar-track' }));
        svg.appendChild(svgElement('rect', { x: 165, y: y, width: Math.max(2, item.mean * 350), height: 19, rx: 4, class: 'wa-item-bar' }));
        svg.appendChild(svgElement('text', { x: 528, y: y + 14, class: 'wa-svg-value' }, formatPercent(item.mean) + ' n=' + item.n));
      });
      return svg;
    }

    function radarChart(data) {
      if (data.length < 3) return emptyChart('有效条目不足 3 个，不显示雷达图');
      var svg = baseSVG(340);
      var cx = 320;
      var cy = 160;
      var radius = 105;
      function pointAt(index, scale) {
        var angle = -Math.PI / 2 + index * Math.PI * 2 / data.length;
        return { x: cx + Math.cos(angle) * radius * scale, y: cy + Math.sin(angle) * radius * scale };
      }
      [0.25, 0.5, 0.75, 1].forEach(function (scale) {
        var points = data.map(function (item, index) {
          var point = pointAt(index, scale);
          return point.x + ',' + point.y;
        }).join(' ');
        svg.appendChild(svgElement('polygon', { points: points, class: 'wa-radar-grid' }));
      });
      data.forEach(function (item, index) {
        var outer = pointAt(index, 1);
        var labelPoint = pointAt(index, 1.22);
        svg.appendChild(svgElement('line', { x1: cx, y1: cy, x2: outer.x, y2: outer.y, class: 'wa-grid-line' }));
        var label = item.name.length > 9 ? item.name.slice(0, 8) + '…' : item.name;
        svg.appendChild(svgElement('text', {
          x: labelPoint.x, y: labelPoint.y + 4, 'text-anchor': labelPoint.x < cx - 5 ? 'end' : labelPoint.x > cx + 5 ? 'start' : 'middle', class: 'wa-svg-label'
        }, label));
      });
      var valuePoints = data.map(function (item, index) {
        var point = pointAt(index, item.mean);
        return point.x + ',' + point.y;
      }).join(' ');
      svg.appendChild(svgElement('polygon', { points: valuePoints, class: 'wa-radar-value' }));
      data.forEach(function (item, index) {
        var point = pointAt(index, item.mean);
        svg.appendChild(svgElement('circle', { cx: point.x, cy: point.y, r: 4, class: 'wa-trend-point' }));
      });
      return svg;
    }

    function kpiGrid(entries) {
      var grid = el('div', 'wa-kpis');
      entries.forEach(function (entry) {
        var card = el('div', 'wa-kpi');
        card.appendChild(el('span', 'wa-kpi-label', entry[0]));
        card.appendChild(el('strong', 'wa-kpi-value', entry[1]));
        grid.appendChild(card);
      });
      return grid;
    }

    function showError(error) {
      var message = error && error.message ? error.message : String(error);
      var view = rootElement.querySelector('[data-view]');
      if (view) {
        view.replaceChildren(el('div', 'wa-error', message));
      } else {
        rootElement.replaceChildren(el('div', 'wa-error', message));
      }
    }

    function openModal(title) {
      var overlay = el('div', 'wa-modal-backdrop');
      var modal = el('section', 'wa-modal');
      modal.setAttribute('role', 'dialog');
      modal.setAttribute('aria-modal', 'true');
      var heading = el('div', 'wa-modal-heading');
      heading.appendChild(el('h2', '', title));
      var close = makeButton('关闭', 'wa-button wa-button-quiet');
      heading.appendChild(close);
      modal.appendChild(heading);
      var body = el('div', 'wa-modal-body');
      modal.appendChild(body);
      overlay.appendChild(modal);
      rootElement.appendChild(overlay);
      function closeModal() { overlay.remove(); }
      close.addEventListener('click', closeModal);
      overlay.addEventListener('click', function (event) { if (event.target === overlay) closeModal(); });
      return { overlay: overlay, body: body, close: closeModal };
    }

    function formField(labelText, control) {
      var label = el('label', 'wa-field');
      label.appendChild(el('span', '', labelText));
      label.appendChild(control);
      return label;
    }

    function modalMessage(body) {
      var message = el('p', 'wa-form-message');
      body.appendChild(message);
      return message;
    }

    function showItemDetailModal(item, scope, analytics) {
      var modal = openModal((item.name || item.key) + ' · 详细问题');
      var body = modal.body;
      var kpiEntries = [
        ['条目', item.name || item.key],
        ['量规 / 版本', (item.rubricId || '') + ' / ' + (item.rubricVersion || '')],
        ['有效批改', item.n],
        ['平均得分率', formatPercent(item.mean)],
        ['问题条数', item.issueCount]
      ];
      if (scope === 'class') kpiEntries.push(['涉及学生', item.studentCount]);
      body.appendChild(kpiGrid(kpiEntries));

      var subPanel = el('section', 'wa-panel');
      subPanel.appendChild(el('h3', '', '子维度问题统计'));
      if (!item.subDimensions || !item.subDimensions.length) {
        subPanel.appendChild(el('p', 'wa-help', '该条目暂无详细问题记录。通过 JS API / JSON / CSV 在 items[].issues 中写入子维度、程度、位置、描述、原文证据与建议后，即可在此查看。'));
      } else {
        var totalIssues = item.subDimensions.reduce(function (sum, sub) { return sum + sub.count; }, 0) || 1;
        subPanel.appendChild(makeTable(['子维度', '出现次数', '占比', '程度分布'], item.subDimensions.map(function (sub) {
          var sevText = sub.severity.length ? sub.severity.map(function (s) { return s.label + ' ' + s.count; }).join('、') : '—';
          return [sub.subName || sub.subKey, sub.count, formatPercent(sub.count / totalIssues), sevText];
        })));
      }
      body.appendChild(subPanel);

      var detailPanel = el('section', 'wa-panel');
      detailPanel.appendChild(el('h3', '', '逐条问题明细'));
      var fullTimeline = item.timeline || [];
      var timeline = fullTimeline.slice(0, 300);
      var headers = ['日期', '任务', '子维度', '程度', '位置', '问题描述', '原文证据', '改进建议'];
      if (scope === 'class') headers.splice(2, 0, '学生');
      var studentMap = Object.create(null);
      if (scope === 'class' && analytics && Array.isArray(analytics.students)) {
        analytics.students.forEach(function (s) { studentMap[s.id] = (s.studentNo ? s.studentNo + ' · ' : '') + s.name; });
      }
      if (!timeline.length) {
        detailPanel.appendChild(el('p', 'wa-help', '暂无逐条问题记录。'));
      } else {
        detailPanel.appendChild(makeTable(headers, timeline.map(function (entry) {
          var row = [
            formatDate(entry.assessedAt), entry.taskTitle, entry.subName || entry.subKey,
            entry.severity || '—', entry.location || '—', entry.description || '—',
            entry.evidence || '—', entry.suggestion || '—'
          ];
          if (scope === 'class') row.splice(2, 0, studentMap[entry.studentId] || entry.studentId || '—');
          return row;
        })));
        if (fullTimeline.length > 300) {
          detailPanel.appendChild(el('p', 'wa-help', '仅显示最近 300 条；导出 JSON/CSV 可获取全部数据。'));
        }
      }
      body.appendChild(detailPanel);
    }

    function showAddClass() {
      var modal = openModal('新增班级');
      var form = document.createElement('form');
      var input = document.createElement('input');
      input.required = true;
      input.maxLength = 100;
      form.appendChild(formField('班级名称', input));
      var submit = el('button', 'wa-button wa-button-primary', '保存');
      submit.type = 'submit';
      form.appendChild(submit);
      modal.body.appendChild(form);
      var message = modalMessage(modal.body);
      form.addEventListener('submit', async function (event) {
        event.preventDefault();
        submit.disabled = true;
        try {
          var created = await addClass({ name: input.value });
          modal.close();
          await refreshClasses(false);
          state.classId = created.id;
          rootElement.querySelector('[data-class-select]').value = created.id;
          await showCurrentView();
        } catch (error) {
          message.textContent = error.message;
          submit.disabled = false;
        }
      });
      input.focus();
    }

    function showBatchStudents() {
      if (!state.classId) return;
      var modal = openModal('批量添加学生');
      modal.body.appendChild(el('p', 'wa-help', '每行一名学生：学号,姓名,externalId（可选）。支持 CSV 引号；姓名可重复，学号不可重复。'));
      var form = document.createElement('form');
      var textarea = document.createElement('textarea');
      textarea.rows = 12;
      textarea.required = true;
      textarea.placeholder = '01,学生姓名\n02,学生姓名,host-id';
      form.appendChild(formField('学生名单', textarea));
      var submit = el('button', 'wa-button wa-button-primary', '校验并添加');
      submit.type = 'submit';
      form.appendChild(submit);
      modal.body.appendChild(form);
      var message = modalMessage(modal.body);
      form.addEventListener('submit', async function (event) {
        event.preventDefault();
        submit.disabled = true;
        message.textContent = '';
        try {
          var rows = parseCSVText(textarea.value).filter(function (row) {
            return row.cells.some(function (cell) { return cell.trim(); });
          });
          if (!rows.length) fail('VALIDATION_ERROR', '请至少输入一行学生');
          var students = rows.map(function (row) {
            if (row.cells.length < 2 || row.cells.length > 3) {
              fail('VALIDATION_ERROR', '第 ' + row.line + ' 行应为 2 或 3 列');
            }
            return { studentNo: row.cells[0], name: row.cells[1], externalId: row.cells[2] || '' };
          });
          await addStudents(state.classId, students);
          modal.close();
          await refreshClasses(true);
          await showCurrentView();
        } catch (error) {
          message.textContent = error.message;
          submit.disabled = false;
        }
      });
      textarea.focus();
    }

    function showImport() {
      var modal = openModal('导入 JSON / CSV');
      modal.body.appendChild(el('p', 'wa-help', '先完整校验并预览；发现任何错误都不会提交。再次点击“确认导入”后才写入。'));
      var file = document.createElement('input');
      file.type = 'file';
      file.accept = '.json,.csv,application/json,text/csv';
      modal.body.appendChild(formField('选择文件', file));
      var controls = el('div', 'wa-inline-actions');
      var validateButton = makeButton('读取并校验', 'wa-button');
      var importButton = makeButton('确认导入', 'wa-button wa-button-primary');
      importButton.disabled = true;
      controls.appendChild(validateButton);
      controls.appendChild(importButton);
      modal.body.appendChild(controls);
      var preview = el('pre', 'wa-import-preview', '尚未读取文件');
      modal.body.appendChild(preview);
      var content = '';
      var kind = '';
      var validated = false;

      validateButton.addEventListener('click', async function () {
        importButton.disabled = true;
        validated = false;
        try {
          if (!file.files || !file.files[0]) fail('VALIDATION_ERROR', '请选择文件');
          content = await file.files[0].text();
          kind = /\.csv$/i.test(file.files[0].name) ? 'csv' : /\.json$/i.test(file.files[0].name) ? 'json' : /^\s*[\[{]/.test(content) ? 'json' : 'csv';
          var report = kind === 'json' ? await validateJSON(content) : await validateCSV(content);
          var lines = [
            '文件类型：' + kind.toUpperCase(),
            '班级：' + report.summary.classCount,
            '新增班级：' + report.summary.newClassCount,
            '新增学生：' + report.summary.newStudentCount,
            '新记录：' + report.summary.recordCount,
            '校验结果：' + (report.valid ? '通过，等待确认' : '失败，未提交')
          ];
          report.errors.slice(0, 40).forEach(function (error) {
            lines.push(error.path + '：' + error.message);
          });
          if (report.errors.length > 40) lines.push('其余 ' + (report.errors.length - 40) + ' 个错误未展开');
          preview.textContent = lines.join('\n');
          validated = report.valid;
          importButton.disabled = !report.valid;
        } catch (error) {
          preview.textContent = error.message + '\n未提交任何数据。';
        }
      });
      file.addEventListener('change', function () {
        validated = false;
        importButton.disabled = true;
        preview.textContent = '文件已变更，请重新校验';
      });
      importButton.addEventListener('click', async function () {
        if (!validated) return;
        importButton.disabled = true;
        validateButton.disabled = true;
        try {
          var result = kind === 'json' ? await importJSON(content) : await importCSV(content);
          preview.textContent = '导入完成：新增班级 ' + result.newClassCount + '，新增学生 ' + result.newStudentCount + '，记录 ' + result.recordCount;
          await refreshClasses(false);
          var bundles = normalizeJSONInput(kind === 'json' ? content : JSON.stringify({ classes: [] }));
          if (kind === 'json' && bundles.bundles[0] && bundles.bundles[0].classData.id) {
            state.classId = bundles.bundles[0].classData.id;
          } else if (kind === 'csv') {
            var parsedCSV = normalizeCSVInput(content);
            if (parsedCSV.bundles[0]) state.classId = parsedCSV.bundles[0].classData.id;
          }
          await refreshClasses(true);
          await showCurrentView();
        } catch (error) {
          preview.textContent = error.message + '\n未提交任何数据。';
          validateButton.disabled = false;
        }
      });
    }

    function showExport() {
      var modal = openModal('导出数据');
      modal.body.appendChild(el('p', 'wa-help', 'JSON 为完整备份；CSV 为每个量规条目一行的长表。导出不包含密码哈希，但文件本身不加密。'));
      var format = document.createElement('select');
      [['json', 'JSON 备份'], ['csv', 'CSV 长表']].forEach(function (entry) {
        var option = el('option', '', entry[1]);
        option.value = entry[0];
        format.appendChild(option);
      });
      var scope = document.createElement('select');
      [['current', '当前班级'], ['all', '全部班级']].forEach(function (entry) {
        var option = el('option', '', entry[1]);
        option.value = entry[0];
        scope.appendChild(option);
      });
      if (!state.classId) scope.options[0].disabled = true;
      modal.body.appendChild(formField('格式', format));
      modal.body.appendChild(formField('范围', scope));
      var download = makeButton('生成并下载', 'wa-button wa-button-primary');
      modal.body.appendChild(download);
      var message = modalMessage(modal.body);
      download.addEventListener('click', async function () {
        download.disabled = true;
        try {
          var classId = scope.value === 'current' ? state.classId : undefined;
          var isJSON = format.value === 'json';
          var output = isJSON ? await exportJSON(classId) : await exportCSV(classId);
          var blob = new Blob([isJSON ? output : '\uFEFF' + output], { type: isJSON ? 'application/json;charset=utf-8' : 'text/csv;charset=utf-8' });
          var url = URL.createObjectURL(blob);
          var link = document.createElement('a');
          link.href = url;
          link.download = 'writing-analytics-' + new Date().toISOString().slice(0, 10) + (isJSON ? '.json' : '.csv');
          document.body.appendChild(link);
          link.click();
          link.remove();
          window.setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
          message.textContent = '导出文件已生成。';
          download.disabled = false;
        } catch (error) {
          message.textContent = error.message;
          download.disabled = false;
        }
      });
    }

    /* ---------------- AI 批改 ---------------- */

    var AI_CFG_KEY = 'writing-analytics:' + namespace + ':ai-config';
    var AI_KEY_KEY = 'writing-analytics:' + namespace + ':ai-key';
    var aiStudents = [];

    var ai = {
      loaded: false,
      mode: 'local',
      localEndpoint: 'http://localhost:11434/api/chat',
      localModel: 'qwen2.5:7b',
      visionModel: '',
      provider: 'deepseek',
      baseUrl: AI_PROVIDERS.deepseek.base,
      apiModel: AI_PROVIDERS.deepseek.model,
      apiKey: '',
      rememberKey: false,
      modelConnected: false,
      taskTitle: '',
      grade: '',
      wordRequirement: 600,
      rubric: AI_DEFAULT_RUBRIC,
      overwrite: true,
      running: false,
      files: []
    };

    async function aiLoad() {
      if (ai.loaded) return;
      // 优先从服务端读取统一配置（Key 不回传前端）；失败/未配置则回退本地存储
      if (window.aiService) {
        try {
          var srvCfg = await window.aiService.getConfig();
          if (srvCfg && srvCfg.configured) {
            ai.mode = 'server';
            ai.baseUrl = srvCfg.baseUrl || '';
            ai.apiModel = srvCfg.model || '';
            ai.visionModel = srvCfg.visionModel || '';
            ai.apiKey = '';
            ai.modelConnected = false;
            ai.loaded = true;
            return;
          }
        } catch (ignoreSrv) { /* 后端不可用时回退本地存储 */ }
      }
      var saved = await readJSON(AI_CFG_KEY, null);
      if (saved && typeof saved === 'object') {
        ['mode', 'localEndpoint', 'localModel', 'visionModel', 'provider', 'baseUrl', 'apiModel',
          'taskTitle', 'grade', 'rubric', 'overwrite', 'rememberKey'].forEach(function (key) {
          if (saved[key] !== undefined && saved[key] !== null) ai[key] = saved[key];
        });
        if (saved.mode !== 'api') ai.mode = 'local';
      }
      try {
        ai.apiKey = window.sessionStorage.getItem(AI_KEY_KEY) || window.localStorage.getItem(AI_KEY_KEY) || '';
      } catch (ignore) { ai.apiKey = ''; }
      ai.loaded = true;
    }

    function aiSaveConfig() {
      return writeJSON(AI_CFG_KEY, {
        mode: ai.mode,
        localEndpoint: ai.localEndpoint,
        localModel: ai.localModel,
        visionModel: ai.visionModel,
        provider: ai.provider,
        baseUrl: ai.baseUrl,
        apiModel: ai.apiModel,
        taskTitle: ai.taskTitle,
        grade: ai.grade,
        wordRequirement: ai.wordRequirement,
        rubric: ai.rubric,
        overwrite: ai.overwrite,
        rememberKey: ai.rememberKey
      }).catch(function () {});
    }

    function aiSaveKey() {
      try {
        if (ai.rememberKey && ai.apiKey) {
          window.localStorage.setItem(AI_KEY_KEY, ai.apiKey);
          window.sessionStorage.removeItem(AI_KEY_KEY);
        } else if (ai.apiKey) {
          window.sessionStorage.setItem(AI_KEY_KEY, ai.apiKey);
          window.localStorage.removeItem(AI_KEY_KEY);
        } else {
          window.sessionStorage.removeItem(AI_KEY_KEY);
          window.localStorage.removeItem(AI_KEY_KEY);
        }
      } catch (ignore) {}
    }

    function aiConfig() {
      return {
        mode: ai.mode,
        localEndpoint: ai.localEndpoint,
        localModel: ai.localModel,
        visionModel: ai.visionModel,
        provider: ai.provider,
        baseUrl: ai.baseUrl,
        apiModel: ai.apiModel,
        apiKey: ai.apiKey
      };
    }

    function aiValidateConfig(cfg, forVision) {
      if (cfg.mode === 'server') {
        // 配置与 Key 由服务端持有；此处仅校验前端可见字段
        if (!forVision && !String(cfg.apiModel || '').trim()) {
          fail('AI_CONFIG', '请先在接口设置中配置文本模型，并保存到服务端');
        }
        if (forVision && !String(cfg.visionModel || '').trim()) {
          fail('AI_NO_VISION', '未配置视觉模型：请在接口设置中填写支持图片输入的模型，或手动粘贴作文文字');
        }
        return;
      }
      if (cfg.mode === 'local') {
        if (!/^https?:\/\//.test(cfg.localEndpoint)) {
          fail('AI_CONFIG', '本地接口地址必须以 http:// 或 https:// 开头');
        }
        if (!forVision && !cfg.localModel.trim()) fail('AI_CONFIG', '请填写本地文本模型名');
        if (forVision && !cfg.visionModel.trim()) {
          fail('AI_NO_VISION', '未配置视觉模型：请在接口设置中填写本地多模态模型（如 qwen2.5vl:7b），或手动粘贴作文文字');
        }
      } else {
        if (!/^https?:\/\//.test(cfg.baseUrl)) fail('AI_CONFIG', 'API 地址必须以 http:// 或 https:// 开头');
        if (!cfg.apiKey.trim()) fail('AI_CONFIG', '请填写 API Key');
        if (!forVision && !cfg.apiModel.trim()) fail('AI_CONFIG', '请填写 API 模型名');
        if (forVision && !(cfg.visionModel || '').trim()) {
          fail('AI_NO_VISION', '未配置视觉模型：请在接口设置中填写支持图片输入的模型，或手动粘贴作文文字');
        }
      }
    }

    async function aiCall(cfg, system, user, images, timeoutOverride, jsonMode) {
      // 服务端统一代理模式：API Key 由后端持有，前端不接触、不上传 Key
      if (cfg.mode === 'server' && window.aiService) {
        var srvMessages = [];
        if (system) srvMessages.push({ role: 'system', content: system });
        var srvPic = images || [];
        if (srvPic.length) {
          srvMessages.push({ role: 'user', content: [{ type: 'text', text: user }].concat(srvPic.map(function (src) {
            return { type: 'image_url', image_url: { url: src } };
          })) });
        } else {
          srvMessages.push({ role: 'user', content: user });
        }
        try {
          var srvContent = await window.aiService.chat(srvMessages, { temperature: 0.2 });
          if (!srvContent || !String(srvContent).trim()) throw makeError('AI_EMPTY', '模型返回内容为空');
          return String(srvContent);
        } catch (srvError) {
          var srvMap = { NOT_CONFIGURED: 'AI_CONFIG', TIMEOUT: 'AI_TIMEOUT', NETWORK: 'AI_NETWORK', UPSTREAM: 'AI_HTTP', EMPTY: 'AI_EMPTY', PARSE: 'AI_PARSE', HTTP: 'AI_HTTP' };
          var srvCode = (srvError && srvMap[srvError.code]) || 'AI_NETWORK';
          throw makeError(srvCode, (srvError && srvError.message) || 'AI 调用失败');
        }
      }
      var messages = [];
      if (system) messages.push({ role: 'system', content: system });
      var url;
      var headers = { 'Content-Type': 'application/json' };
      var body;
      var pic = images || [];
      if (cfg.mode === 'local') {
        var localUrl = cfg.localEndpoint.trim();
        if (!/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(\/|$)/i.test(localUrl)) {
          fail('AI_CONFIG', '本地模式只允许连接 localhost / 127.0.0.1，作文不会发出');
        }
        url = localUrl;
        var localMessage = { role: 'user', content: user };
        if (pic.length) localMessage.images = pic.map(function (src) { return String(src).replace(/^data:[^,]+,/, ''); });
        messages.push(localMessage);
        body = {
          model: cfg.modelOverride || cfg.localModel,
          stream: false,
          options: { temperature: 0, num_ctx: 8192 },
          messages: messages
        };
        if (jsonMode) body.format = 'json';
      } else {
        url = cfg.baseUrl.trim().replace(/\/+$/, '') + '/chat/completions';
        headers.Authorization = 'Bearer ' + cfg.apiKey.trim();
        if (pic.length) {
          messages.push({
            role: 'user',
            content: [{ type: 'text', text: user }].concat(pic.map(function (src) {
              return { type: 'image_url', image_url: { url: src } };
            }))
          });
        } else {
          messages.push({ role: 'user', content: user });
        }
        body = { model: cfg.modelOverride || cfg.apiModel, temperature: 0.2, messages: messages };
      }
      var controller = new AbortController();
      var timeout = timeoutOverride || (cfg.mode === 'local' ? 300000 : 180000);
      var timer = window.setTimeout(function () { controller.abort(); }, timeout);
      try {
        var response = await fetch(url, {
          method: 'POST',
          headers: headers,
          body: JSON.stringify(body),
          signal: controller.signal
        });
        if (!response.ok) {
          var detail = '';
          try { detail = (await response.text()).slice(0, 400); } catch (ignore) {}
          throw makeError('AI_HTTP', '模型接口返回 ' + response.status + '：' + detail);
        }
        var payload = await response.json();
        var content = cfg.mode === 'local'
          ? (payload.message && payload.message.content)
          : (payload.choices && payload.choices[0] && payload.choices[0].message && payload.choices[0].message.content);
        if (!content || !String(content).trim()) throw makeError('AI_EMPTY', '模型返回内容为空');
        return String(content);
      } catch (error) {
        if (error && error.name === 'AbortError') {
          throw makeError('AI_TIMEOUT', cfg.mode === 'local'
            ? '本地模型响应超时。首次加载模型或纯 CPU 运行较慢，可换更小的模型。作文没有离开本机。'
            : '外部 API 响应超时。可换更快的模型或稍后重试。');
        }
        if (error && error.code) throw error;
        throw makeError('AI_NETWORK', (cfg.mode === 'local'
          ? '无法连接本机模型：请确认 Ollama 已运行、模型已拉取，并用 OLLAMA_ORIGINS 允许当前页面跨域。作文没有离开本机。'
          : 'API 请求失败：请检查地址、模型名与 Key；若被跨域拦截，可填写你自己的代理地址。') + '（' + error.message + '）');
      } finally {
        window.clearTimeout(timer);
      }
    }

    async function aiOcrImages(images) {
      var cfg = aiConfig();
      aiValidateConfig(cfg, true);
      var model = cfg.visionModel.trim();
      var parts = [];
      for (var index = 0; index < images.length; index += 1) {
        var text = await aiCall(Object.assign({}, cfg, { modelOverride: model }), '', AI_OCR_PROMPT, [images[index]]);
        parts.push(text.trim());
      }
      return parts.join('\n\n');
    }

    function aiFileKind(name) {
      var ext = String(name || '').toLowerCase().split('.').pop();
      if (ext === 'txt' || ext === 'md' || ext === 'markdown') return 'text';
      if (ext === 'docx') return 'docx';
      if (ext === 'pdf') return 'pdf';
      if (/^(png|jpg|jpeg|webp|bmp|gif)$/.test(ext)) return 'image';
      return 'other';
    }

    async function aiExtract(entry) {
      var kind = aiFileKind(entry.name);
      entry.extractStatus = 'working';
      entry.error = '';
      entry.text = '';
      renderAiFiles();
      try {
        if (kind === 'text') {
          entry.text = await entry.file.text();
        } else if (kind === 'docx') {
          entry.text = await extractDocxText(await entry.file.arrayBuffer());
        } else if (kind === 'pdf') {
          var pdf = await extractPdf(await entry.file.arrayBuffer(), options.assetsBase);
          entry.text = pdf.text;
          if (countEssayChars(entry.text) < 40 && pdf.pages.length) {
            entry.text = await aiOcrImages(pdf.pages);
            entry.extractStatus = 'ocr';
          }
        } else if (kind === 'image') {
          entry.text = await aiOcrImages([await readFileAsDataURL(entry.file)]);
          entry.extractStatus = 'ocr';
        } else {
          throw makeError('AI_FILE', '不支持的文件类型：' + entry.name + '。支持 txt/md/docx/pdf/png/jpg/webp');
        }
        if (countEssayChars(entry.text) < 20) {
          throw makeError('AI_EMPTY_ESSAY', '没有识别出足够的作文文字，可点「编辑文字」手动粘贴');
        }
        if (entry.extractStatus === 'working') entry.extractStatus = 'ok';
      } catch (error) {
        entry.extractStatus = 'error';
        entry.error = error && error.message ? error.message : String(error);
      }
      if (!entry.studentId) entry.studentId = aiMatchStudent(entry.name);
      renderAiFiles();
    }

    function aiMatchStudent(fileName) {
      var base = String(fileName || '').replace(/\.[^.]+$/, '');
      var best = '';
      var bestLength = 0;
      aiStudents.forEach(function (student) {
        [student.name, student.studentNo, student.externalId].forEach(function (token) {
          var value = String(token || '').trim();
          if (!value) return;
          if (base.indexOf(value) !== -1 && value.length > bestLength) {
            best = student.id;
            bestLength = value.length;
          }
        });
      });
      return best;
    }

    function aiStudentLabel(studentId) {
      var student = aiStudents.find(function (item) { return item.id === studentId; });
      if (!student) return '（未匹配）';
      return (student.studentNo ? student.studentNo + ' ' : '') + student.name;
    }

    function aiFillTemplate(template, vars) {
      var output = template;
      Object.keys(vars).forEach(function (key) {
        output = output.split('{{' + key + '}}').join(String(vars[key]));
      });
      return output;
    }

    function aiLooseNameMatch(left, right) {
      var a = String(left || '').replace(/\s+/g, '');
      var b = String(right || '').replace(/\s+/g, '');
      if (!a || !b) return false;
      return a === b || a.indexOf(b) !== -1 || b.indexOf(a) !== -1;
    }

    function aiMapIssues(list) {
      if (!Array.isArray(list)) return [];
      return list.slice(0, 20).map(function (issue) {
        if (!issue || typeof issue !== 'object') return null;
        var subName = String(issue.subDimension || issue.subName || '').trim();
        var description = String(issue.description || '').trim();
        if (!subName || !description) return null;
        return {
          subKey: aiSlug(subName, 'issue'),
          subName: subName,
          severity: String(issue.severity || '').trim(),
          location: String(issue.location || '').trim(),
          description: description,
          evidence: String(issue.evidence || '').trim(),
          suggestion: String(issue.suggestion || '').trim()
        };
      }).filter(function (item) { return !!item; });
    }

    function aiCleanBasis(text) {
      var value = String(text || '').trim();
      if (!value || /^(…|\.{3})$/.test(value)) return '';
      if (/^原文证据\s*[+＋]/.test(value)) return '';
      if (/^(原文原句|对应量规条目|原文证据 \+ 对应量规条目描述)$/.test(value)) return '';
      return value;
    }

    function aiBuildItems(data, wordCount) {
      var definitions = parseRubricLoose(ai.rubric);
      var scores = Array.isArray(data.rubric_scores) ? data.rubric_scores : [];
      var items = [];
      function push(name, max, hit) {
        var limit = Number(max);
        if (!isFinite(limit) || limit <= 0) return;
        var score = hit ? Number(hit.score) : 0;
        if (!isFinite(score)) score = 0;
        score = Math.max(0, Math.min(limit, Math.round(score)));
        items.push({
          key: aiSlug(name, 'item-' + (items.length + 1)),
          name: name,
          score: score,
          max: limit,
          comment: hit ? aiCleanBasis(hit.basis) : '模型未覆盖此条目，系统按 0 分计。',
          issues: hit ? aiMapIssues(hit.issues) : []
        });
      }
      if (definitions.length) {
        definitions.forEach(function (definition) {
          var hit = null;
          for (var index = 0; index < scores.length; index += 1) {
            if (aiLooseNameMatch(scores[index].item, definition.name)) { hit = scores[index]; break; }
          }
          push(definition.name, definition.max, hit);
        });
      } else {
        scores.forEach(function (score, index) {
          push(String(score.item || ('条目 ' + (index + 1))).trim(), Number(score.max), score);
        });
      }
      if (!items.length) throw makeError('AI_BAD_JSON', '模型没有返回可用的评分条目');
      var wordItem = items.find(function (item) { return /字数/.test(item.name); });
      var requirement = Number(ai.wordRequirement) || 0;
      if (wordItem && requirement > 0) {
        wordItem.score = wordCount >= requirement
          ? wordItem.max
          : Math.max(0, Math.floor(wordItem.max * wordCount / requirement));
        wordItem.comment = (wordCount >= requirement ? '字数达标' : '字数不足') +
          '（系统统计，非模型估计）：全文 ' + wordCount + ' 字，要求 ' + requirement + ' 字。' +
          (wordItem.comment ? ' 模型原依据：' + wordItem.comment : '');
      }
      return items;
    }

    async function aiGradeEntry(entry) {
      var cfg = aiConfig();
      aiValidateConfig(cfg, false);
      var essay = String(entry.text || '').trim();
      var wordCount = countEssayChars(essay);
      if (!essay) throw makeError('AI_EMPTY_ESSAY', '作文文字为空');
      var history = '';
      try {
        var analytics = await getStudentAnalytics(state.classId, entry.studentId);
        history = analytics.records.filter(function (record) { return record.aiComment; })
          .slice(0, 3).map(function (record, index) { return (index + 1) + '. ' + record.aiComment; }).join('\n');
      } catch (ignore) {}
      var user = aiFillTemplate(AI_USER_TEMPLATE, {
        title: ai.taskTitle.trim() || '（未填写题目）',
        grade: ai.grade.trim() || '（未填写）',
        wordRequirement: Number(ai.wordRequirement) > 0 ? ai.wordRequirement + ' 字' : '未要求',
        rubric: buildRubricPrompt(ai.rubric),
        student: aiStudentLabel(entry.studentId),
        wordCount: wordCount,
        essay: essay,
        history: history || '暂无既往记录'
      });
      var raw = await aiCall(cfg, AI_SYSTEM_PROMPT, user, null, undefined, true);
      var data;
      try {
        data = parseModelJson(raw);
      } catch (firstError) {
        aiSetProgress('模型返回的 JSON 有语法错误，正在自动修复…');
        var repairedRaw = await aiCall(
          cfg,
          '你是 JSON 修复器。只输出一个合法 JSON，不要 markdown 代码块，不要解释文字。',
          '下面这段 JSON 存在语法错误（常见为字符串内未转义的双引号、缺少逗号或括号）。请在不改变字段含义和文字内容的前提下修复为合法 JSON，只输出修复后的 JSON：\n\n' + raw,
          null,
          undefined,
          true
        );
        try {
          data = parseModelJson(repairedRaw);
          raw = repairedRaw;
        } catch (secondError) {
          throw makeError('AI_BAD_JSON', '模型返回的 JSON 无法解析，自动修复也未成功。可点「重新批改」，或换一个模型。原始错误：' + firstError.message);
        }
      }
      var items = aiBuildItems(data, wordCount);
      var total = items.reduce(function (sum, item) { return sum + item.score; }, 0);
      var totalMax = items.reduce(function (sum, item) { return sum + item.max; }, 0);
      entry.wordCount = wordCount;
      entry.raw = raw;
      entry.result = data;
      entry.normalized = {
        items: items,
        totalScore: total,
        totalMax: totalMax,
        scoreRate: totalMax > 0 ? total / totalMax : 0,
        comment: String(data.comment || '').trim(),
        modelEssay: String(data.model_essay || '').trim(),
        wordCount: wordCount
      };
      entry.editing = false;
      entry.edited = false;
      aiSnapshot(entry);
    }

    function aiDiagnosisBlock(data) {
      var cfg = aiConfig();
      return {
        provider: cfg.mode,
        model: cfg.mode === 'local' ? cfg.localModel : cfg.apiModel,
        at: new Date().toISOString(),
        styleProfile: (data.style_profile || []).map(function (item) {
          return {
            dimension: String(item.dimension || '').trim(),
            observation: String(item.observation || '').trim(),
            evidence: String(item.evidence || '').trim()
          };
        }),
        highlights: (data.highlights || []).map(function (item) {
          return {
            quote: String(item.quote || '').trim(),
            whyGood: String(item.why_good || '').trim(),
            keepReason: String(item.keep_reason || '').trim()
          };
        }),
        revisions: (data.revisions || []).map(function (item) {
          return {
            anchor: String(item.anchor || '').trim(),
            quote: String(item.quote || '').trim(),
            how: String(item.how || '').trim(),
            after: String(item.after || '').trim()
          };
        }),
        oneTry: String(data.one_try || '').trim(),
        teacherNote: String(data.teacher_note || '').trim(),
        uncertainties: (data.uncertainties || []).map(function (item) { return String(item || '').trim(); })
          .filter(function (item) { return !!item; })
      };
    }

    async function aiWriteEntry(entry) {
      if (!entry.normalized) throw makeError('AI_NOT_GRADED', '该文件还没有批改结果');
      if (!entry.studentId) throw makeError('AI_NO_STUDENT', '请先为该文件选择学生');
      var title = ai.taskTitle.trim();
      if (!title) throw makeError('AI_CONFIG', '请填写作文题目');
      var taskId = 'ai-task-' + aiHash(title);
      if (ai.overwrite) {
        var analytics = await getStudentAnalytics(state.classId, entry.studentId);
        var existing = analytics.records.filter(function (record) { return record.taskId === taskId; });
        for (var index = 0; index < existing.length; index += 1) {
          await deleteRecord(state.classId, existing[index].id);
        }
      }
      var data = entry.result || {};
      return addRecord({
        classId: state.classId,
        studentId: entry.studentId,
        taskId: taskId,
        taskTitle: title,
        assessedAt: new Date().toISOString(),
        rubricId: 'ai-writing-rubric',
        rubricVersion: 'v' + aiHash(ai.rubric),
        wordCount: entry.normalized.wordCount,
        wordRequirement: Number(ai.wordRequirement) > 0 ? Number(ai.wordRequirement) : undefined,
        items: entry.normalized.items,
        essayText: entry.text,
        aiComment: entry.normalized.comment,
        modelEssay: entry.normalized.modelEssay,
        ai: aiDiagnosisBlock(data),
        demo: false
      });
    }

    function formatFileSize(size) {
      var value = Number(size) || 0;
      if (value < 1024) return value + ' B';
      if (value < 1024 * 1024) return (value / 1024).toFixed(1) + ' KB';
      return (value / 1024 / 1024).toFixed(1) + ' MB';
    }

    function aiTextControl(fieldName, value, placeholder, type) {
      var input = document.createElement('input');
      input.type = type || 'text';
      input.value = value === undefined || value === null ? '' : String(value);
      if (placeholder) input.placeholder = placeholder;
      input.setAttribute('data-ai-field', fieldName);
      return input;
    }

    function aiLabeled(labelText, control) {
      var field = el('label', 'wa-field');
      field.appendChild(el('span', '', labelText));
      field.appendChild(control);
      return field;
    }

    function aiModeNote() {
      if (ai.mode === 'local') return '本地模式只连接 localhost / 127.0.0.1 的 Ollama，作文不会离开本机。需先运行本地模型（见插件目录 local-model 文件夹）。';
      if (ai.mode === 'server') return '服务端统一配置：Key 保存在服务器，所有师生设备共用，学生浏览器看不到 Key。保存配置需要教师管理密码。';
      return '外部 API 模式下作文会发送到你填写的服务商，可能产生费用；Key 仅保存在当前浏览器。浏览器直连若被跨域拦截，请填写你自己部署的代理地址。';
    }

    function applyAiModeUI() {
      var wrap = rootElement.querySelector('[data-ai]');
      if (!wrap) return;
      var local = wrap.querySelector('[data-ai-local]');
      var remote = wrap.querySelector('[data-ai-api]');
      if (local) local.hidden = ai.mode !== 'local';
      if (remote) remote.hidden = !(ai.mode === 'api' || ai.mode === 'server');
      var saveBtn = wrap.querySelector('[data-ai-action="save-server"]');
      if (saveBtn) saveBtn.hidden = ai.mode !== 'server';
      var rememberRow = wrap.querySelector('[data-ai-remember]');
      if (rememberRow) rememberRow.hidden = ai.mode === 'server';
      var note = wrap.querySelector('[data-ai-mode-note]');
      if (note) note.textContent = aiModeNote();
      Array.prototype.forEach.call(wrap.querySelectorAll('input[name="wa-ai-mode"]'), function (radio) {
        radio.checked = radio.value === ai.mode;
      });
      updateAiRubricHint();
      updateAiSummaries();
    }

    function updateAiRubricHint() {
      var hint = rootElement.querySelector('[data-ai-rubric-hint]');
      if (!hint) return;
      var count = parseRubricLoose(ai.rubric).length;
      hint.textContent = count
        ? '已识别 ' + count + ' 条量规，模型必须逐条给分。'
        : '未识别到「条目：分值」格式，将直接使用模型返回的条目。';
      hint.classList.toggle('wa-warn', count === 0);
    }

    function aiFold(title, noteAttr) {
      var details = document.createElement('details');
      details.className = 'wa-ai-fold';
      var summary = el('summary', 'wa-ai-fold-summary');
      summary.appendChild(el('span', 'wa-ai-fold-arrow', '▸'));
      summary.appendChild(el('strong', 'wa-ai-fold-title', title));
      var status = el('span', 'wa-ai-fold-status is-muted');
      status.setAttribute(noteAttr, '');
      status.appendChild(el('i', 'wa-ai-dot'));
      var note = el('span', 'wa-ai-fold-note', '');
      note.setAttribute(noteAttr + '-text', '');
      status.appendChild(note);
      summary.appendChild(status);
      var toggle = el('span', 'wa-ai-fold-toggle', '展开');
      summary.appendChild(toggle);
      details.appendChild(summary);
      details.addEventListener('toggle', function () {
        toggle.textContent = details.open ? '收起' : '展开';
        if (details.open) {
          Array.prototype.forEach.call(rootElement.querySelectorAll('.wa-ai-fold[open]'), function (other) {
            if (other !== details) other.open = false;
          });
        }
      });
      var body = el('div', 'wa-ai-fold-body');
      details.appendChild(body);
      return { details: details, body: body };
    }

    function aiSetFoldStatus(attr, text, tone) {
      var status = rootElement.querySelector('[' + attr + ']');
      if (!status) return;
      status.className = 'wa-ai-fold-status is-' + tone;
      status.title = text;
      var note = status.querySelector('[' + attr + '-text]');
      if (note) note.textContent = text;
    }

    function updateAiSummaries() {
      var modelTone = 'muted';
      var modelText;
      if (ai.mode === 'server') {
        var srvModel = String(ai.apiModel || '').trim();
        modelText = '服务端统一配置 · ' + (srvModel || '未选模型');
        if (!srvModel) {
          modelText += ' · 待配置';
          modelTone = 'warn';
        } else if (ai.modelConnected) {
          modelText += ' · 已连接';
          modelTone = 'ok';
        }
      } else if (ai.mode === 'local') {
        var localModel = String(ai.localModel || '').trim();
        modelText = '本地 · ' + (localModel || '未选模型');
        if (!localModel) {
          modelTone = 'warn';
        } else if (ai.modelConnected) {
          modelText += ' · 已连接';
          modelTone = 'ok';
        }
      } else {
        var provider = AI_PROVIDERS[ai.provider];
        var apiModel = String(ai.apiModel || '').trim();
        modelText = ((provider && provider.label) || '外部 API') + ' · ' + (apiModel || '未选模型');
        if (!apiModel || !String(ai.apiKey || '').trim()) {
          modelText += ' · 待填写';
          modelTone = 'warn';
        } else if (ai.modelConnected) {
          modelText += ' · 已连接';
          modelTone = 'ok';
        }
      }
      aiSetFoldStatus('data-ai-model-note', modelText, modelTone);

      var title = String(ai.taskTitle || '').trim();
      var count = parseRubricLoose(ai.rubric).length;
      var taskText = (title || '未填写题目') + ' · ' + (count ? count + ' 条量规' : '量规未识别');
      var taskTone = title && count ? 'ok' : 'warn';
      var grade = String(ai.grade || '').trim();
      if (grade) taskText += ' · ' + grade;
      aiSetFoldStatus('data-ai-task-note', taskText, taskTone);
    }

    function buildAiView() {
      var wrap = el('div', 'wa-ai');
      wrap.setAttribute('data-ai', '');
      wrap.appendChild(el('h2', 'wa-view-title', 'AI 批改 · 按班级批量'));
      wrap.appendChild(el('p', 'wa-help', '导入学生作文（txt / md / docx / pdf / 图片），模型逐篇评分、给出详细诊断与评语，并基于该生原文写出同题高分范文。批改结果可逐项人工修改（分数、条目评语、问题明细、总评语、范文、诊断），确认后写入成长档案。核心统计与 JSON/CSV 导入不依赖本模块。'));
      if (!aiStudents.length) {
        wrap.appendChild(el('p', 'wa-warn', '当前班级还没有学生：请先在顶部「批量学生」导入名单，或切换到已有学生的班级。没有学生时无法匹配和写入。'));
      }

      var config = el('div', 'wa-ai-fold-inner');
      var modes = el('div', 'wa-ai-modes');
      [['server', '服务端统一配置（推荐 · 跨设备）'], ['local', '本地 Ollama（作文不出本机）'], ['api', '外部 API（浏览器直连）']].forEach(function (pair) {
        var label = el('label', 'wa-ai-mode');
        var radio = document.createElement('input');
        radio.type = 'radio';
        radio.name = 'wa-ai-mode';
        radio.value = pair[0];
        radio.setAttribute('data-ai-field', 'mode');
        label.appendChild(radio);
        label.appendChild(document.createTextNode(' ' + pair[1]));
        modes.appendChild(label);
      });
      config.appendChild(modes);
      config.appendChild(el('p', 'wa-help', aiModeNote())).setAttribute('data-ai-mode-note', '');

      var localPanel = el('div', 'wa-ai-grid');
      localPanel.setAttribute('data-ai-local', '');
      localPanel.appendChild(aiLabeled('本机接口地址', aiTextControl('localEndpoint', ai.localEndpoint, 'http://localhost:11434/api/chat')));
      localPanel.appendChild(aiLabeled('本地文本模型', aiTextControl('localModel', ai.localModel, '例如 qwen2.5:7b')));
      localPanel.appendChild(aiLabeled('本地视觉模型（识别图片）', aiTextControl('visionModel', ai.visionModel, '例如 qwen2.5vl:7b')));
      config.appendChild(localPanel);

      var apiPanel = el('div', 'wa-ai-grid');
      apiPanel.setAttribute('data-ai-api', '');
      var providerSelect = document.createElement('select');
      providerSelect.setAttribute('data-ai-field', 'provider');
      Object.keys(AI_PROVIDERS).forEach(function (key) {
        var option = document.createElement('option');
        option.value = key;
        option.textContent = AI_PROVIDERS[key].label;
        providerSelect.appendChild(option);
      });
      providerSelect.value = ai.provider;
      apiPanel.appendChild(aiLabeled('服务商', providerSelect));
      apiPanel.appendChild(aiLabeled('API 地址（Base URL）', aiTextControl('baseUrl', ai.baseUrl, 'https://api.example.com/v1')));
      apiPanel.appendChild(aiLabeled('文本模型', aiTextControl('apiModel', ai.apiModel, '例如 deepseek-chat')));
      apiPanel.appendChild(aiLabeled('视觉模型（识别图片，可留空）', aiTextControl('visionModel', ai.visionModel, '例如 gpt-4o-mini / qwen-vl-plus')));
      var keyInput = aiTextControl('apiKey', ai.apiKey, '留空则不修改当前 Key', 'password');
      keyInput.autocomplete = 'off';
      apiPanel.appendChild(aiLabeled('API Key', keyInput));
      var serverStatus = el('p', 'wa-help', '');
      serverStatus.setAttribute('data-ai-server-status', '');
      apiPanel.appendChild(serverStatus);
      var remember = el('label', 'wa-ai-check');
      remember.setAttribute('data-ai-remember', '');
      var rememberBox = document.createElement('input');
      rememberBox.type = 'checkbox';
      rememberBox.setAttribute('data-ai-field', 'rememberKey');
      if (ai.rememberKey) rememberBox.checked = true;
      remember.appendChild(rememberBox);
      remember.appendChild(document.createTextNode(' 记住 Key（仅外部直连模式；保存在本机 localStorage，公共电脑不要勾选）'));
      apiPanel.appendChild(remember);
      var pwInput = aiTextControl('teacherPassword', '', '保存/修改配置时必填', 'password');
      pwInput.autocomplete = 'off';
      apiPanel.appendChild(aiLabeled('教师管理密码', pwInput));
      var saveRow = el('div', 'wa-inline-actions');
      var saveBtn = makeButton('保存配置到服务端', 'wa-button wa-button-primary');
      saveBtn.setAttribute('data-ai-action', 'save-server');
      saveRow.appendChild(saveBtn);
      var saveMsg = el('span', 'wa-help', '');
      saveMsg.setAttribute('data-ai-save', '');
      saveRow.appendChild(saveMsg);
      apiPanel.appendChild(saveRow);
      config.appendChild(apiPanel);

      var testRow = el('div', 'wa-inline-actions');
      var testButton = makeButton('检测连接', 'wa-button');
      testButton.setAttribute('data-ai-action', 'test');
      testRow.appendChild(testButton);
      var testMessage = el('span', 'wa-help', '');
      testMessage.setAttribute('data-ai-test', '');
      testRow.appendChild(testMessage);
      config.appendChild(testRow);
      var foldRow = el('div', 'wa-ai-fold-row');
      var modelFold = aiFold('批改模型', 'data-ai-model-note');
      modelFold.body.appendChild(config);
      foldRow.appendChild(modelFold.details);

      var task = el('div', 'wa-ai-fold-inner');
      var taskGrid = el('div', 'wa-ai-grid');
      taskGrid.appendChild(aiLabeled('作文题目', aiTextControl('taskTitle', ai.taskTitle, '例如《我最____的一天》')));
      taskGrid.appendChild(aiLabeled('年级与教材', aiTextControl('grade', ai.grade, '例如 三年级 · 统编版')));
      taskGrid.appendChild(aiLabeled('要求字数', aiTextControl('wordRequirement', ai.wordRequirement, '600', 'number')));
      task.appendChild(taskGrid);
      var rubric = document.createElement('textarea');
      rubric.rows = 5;
      rubric.value = ai.rubric;
      rubric.setAttribute('data-ai-field', 'rubric');
      task.appendChild(aiLabeled('评分量规（每行「条目名：分值」，全班统一）', rubric));
      var rubricHint = el('p', 'wa-help', '');
      rubricHint.setAttribute('data-ai-rubric-hint', '');
      task.appendChild(rubricHint);
      var overwriteRow = el('label', 'wa-ai-check');
      var overwrite = document.createElement('input');
      overwrite.type = 'checkbox';
      overwrite.setAttribute('data-ai-field', 'overwrite');
      overwrite.checked = !!ai.overwrite;
      overwriteRow.appendChild(overwrite);
      overwriteRow.appendChild(document.createTextNode(' 写入时覆盖同一题目的旧批改（避免重复记录）'));
      task.appendChild(overwriteRow);
      var taskFold = aiFold('任务与评分量规', 'data-ai-task-note');
      taskFold.body.appendChild(task);
      foldRow.appendChild(taskFold.details);
      wrap.appendChild(foldRow);

      var importPanel = el('section', 'wa-panel');
      importPanel.appendChild(el('h3', '', '1 · 批量导入作文'));
      var drop = el('div', 'wa-ai-drop');
      drop.setAttribute('data-ai-drop', '');
      drop.tabIndex = 0;
      drop.appendChild(el('strong', '', '把作文文件拖到这里'));
      drop.appendChild(el('span', '', '支持 txt / md / docx / pdf / png / jpg / webp，可一次选择多个文件；文件名含学生姓名或学号会自动匹配。'));
      var pickButton = makeButton('选择文件', 'wa-button wa-button-primary');
      pickButton.setAttribute('data-ai-action', 'pick');
      drop.appendChild(pickButton);
      var fileInput = document.createElement('input');
      fileInput.type = 'file';
      fileInput.multiple = true;
      fileInput.accept = '.txt,.md,.markdown,.docx,.pdf,.png,.jpg,.jpeg,.webp,.bmp,.gif';
      fileInput.hidden = true;
      fileInput.setAttribute('data-ai-file-input', '');
      drop.appendChild(fileInput);
      importPanel.appendChild(drop);
      var fileTools = el('div', 'wa-inline-actions');
      var clearButton = makeButton('清空文件', 'wa-button');
      clearButton.setAttribute('data-ai-action', 'clear-files');
      fileTools.appendChild(clearButton);
      var fileCount = el('span', 'wa-help', '');
      fileCount.setAttribute('data-ai-count', '');
      fileTools.appendChild(fileCount);
      importPanel.appendChild(fileTools);
      var fileList = el('div', '');
      fileList.setAttribute('data-ai-files', '');
      importPanel.appendChild(fileList);
      wrap.appendChild(importPanel);

      var runPanel = el('section', 'wa-panel');
      runPanel.appendChild(el('h3', '', '2 · 批改与写入'));
      var runRow = el('div', 'wa-inline-actions');
      var runButton = makeButton('开始批改', 'wa-button wa-button-primary');
      runButton.setAttribute('data-ai-action', 'run');
      runButton.setAttribute('data-ai-run', '');
      runRow.appendChild(runButton);
      var writeAll = makeButton('全部写入档案', 'wa-button');
      writeAll.setAttribute('data-ai-action', 'write-all');
      runRow.appendChild(writeAll);
      var progress = el('span', 'wa-help', '');
      progress.setAttribute('data-ai-progress', '');
      runRow.appendChild(progress);
      runPanel.appendChild(runRow);
      runPanel.appendChild(el('p', 'wa-help', '批改结果先在这里预览。点「人工修改结果」可改分数、评语、问题明细、范文与诊断；修改后点「写入档案」按修改后的内容入库。写入后可在「班级整体 / 学生个人」查看。'));
      var results = el('div', '');
      results.setAttribute('data-ai-results', '');
      runPanel.appendChild(results);
      wrap.appendChild(runPanel);

      updateAiSummaries();
      bindAiEvents(wrap);
      return wrap;
    }

    function bindAiEvents(wrap) {
      wrap.addEventListener('click', function (event) {
        var action = event.target.closest ? event.target.closest('[data-ai-action]') : null;
        if (!action) return;
        var name = action.getAttribute('data-ai-action');
        var fileId = action.getAttribute('data-ai-id');
        if (name === 'pick') {
          var input = wrap.querySelector('[data-ai-file-input]');
          if (input) input.click();
        } else if (name === 'test') {
          aiTestConnection();
        } else if (name === 'save-server') {
          aiSaveToServer();
        } else if (name === 'clear-files') {
          if (ai.running) return;
          ai.files = [];
          renderAiFiles();
          renderAiResults();
        } else if (name === 'run') {
          aiRunBatch();
        } else if (name === 'write-all') {
          aiWriteAll();
        } else if (name === 'remove-file') {
          if (ai.running) return;
          ai.files = ai.files.filter(function (entry) { return entry.id !== fileId; });
          renderAiFiles();
          renderAiResults();
        } else if (name === 'edit-text') {
          var entry = ai.files.find(function (item) { return item.id === fileId; });
          if (entry) aiEditText(entry);
        } else if (name === 'retry-extract') {
          var retry = ai.files.find(function (item) { return item.id === fileId; });
          if (retry) aiExtract(retry);
        } else if (name === 'write-one') {
          var target = ai.files.find(function (item) { return item.id === fileId; });
          if (target) aiWriteOne(target);
        } else if (name === 'toggle-edit') {
          var editingEntry = ai.files.find(function (item) { return item.id === fileId; });
          if (editingEntry) {
            editingEntry.editing = !editingEntry.editing;
            renderAiResults();
          }
        } else if (name === 'restore-ai') {
          var restoreEntry = ai.files.find(function (item) { return item.id === fileId; });
          if (restoreEntry) {
            aiRestore(restoreEntry);
            renderAiFiles();
            renderAiResults();
          }
        } else if (name === 'remove-issue') {
          var issueEntry = ai.files.find(function (item) { return item.id === fileId; });
          if (issueEntry && issueEntry.normalized) {
            var itemIndex = Number(action.getAttribute('data-ai-item'));
            var issueIndex = Number(action.getAttribute('data-ai-issue'));
            var targetItem = issueEntry.normalized.items[itemIndex];
            if (targetItem && Array.isArray(targetItem.issues)) {
              targetItem.issues.splice(issueIndex, 1);
              issueEntry.edited = true;
              if (issueEntry.status === 'written') issueEntry.status = 'done';
              renderAiResults();
            }
          }
        }
      });
      wrap.addEventListener('change', function (event) {
        var edit = event.target.closest ? event.target.closest('[data-ai-edit]') : null;
        if (edit) { aiApplyEdit(edit, true); return; }
        var field = event.target.closest ? event.target.closest('[data-ai-field]') : null;
        if (field) { applyAiField(field); return; }
        if (event.target.matches && event.target.matches('[data-ai-file-input]')) {
          aiAddFiles(event.target.files);
          event.target.value = '';
          return;
        }
        var select = event.target.closest ? event.target.closest('[data-ai-student]') : null;
        if (select) {
          var entry = ai.files.find(function (item) { return item.id === select.getAttribute('data-ai-student'); });
          if (entry) entry.studentId = select.value;
        }
      });
      wrap.addEventListener('input', function (event) {
        var edit = event.target.closest ? event.target.closest('[data-ai-edit]') : null;
        if (edit) { aiApplyEdit(edit, false); return; }
        var field = event.target.closest ? event.target.closest('[data-ai-field]') : null;
        if (!field || field.type === 'checkbox' || field.type === 'radio') return;
        applyAiField(field, false);
      });
      var drop = wrap.querySelector('[data-ai-drop]');
      if (drop) {
        ['dragenter', 'dragover'].forEach(function (type) {
          drop.addEventListener(type, function (event) {
            event.preventDefault();
            drop.classList.add('wa-ai-drop-active');
          });
        });
        ['dragleave', 'drop'].forEach(function (type) {
          drop.addEventListener(type, function (event) {
            event.preventDefault();
            drop.classList.remove('wa-ai-drop-active');
          });
        });
        drop.addEventListener('drop', function (event) {
          if (event.dataTransfer && event.dataTransfer.files) aiAddFiles(event.dataTransfer.files);
        });
      }
    }

    function applyAiField(field, persist) {
      var key = field.getAttribute('data-ai-field');
      if (!key) return;
      var value = field.type === 'checkbox' ? field.checked
        : (field.type === 'number' ? Number(field.value) || 0 : field.value);
      if (key === 'teacherPassword') {
        ai.teacherPassword = value;
        return;
      }
      if (key === 'apiKey') {
        ai.apiKey = value;
        ai.modelConnected = false;
        if (ai.mode !== 'server') aiSaveKey(); // 服务端模式 Key 不落本地 localStorage
        updateAiSummaries();
        return;
      }
      if (key === 'provider') {
        ai.provider = value;
        var preset = AI_PROVIDERS[value];
        if (preset) {
          if (preset.base) {
            ai.baseUrl = preset.base;
            var baseInput = rootElement.querySelector('[data-ai-field="baseUrl"]');
            if (baseInput) baseInput.value = preset.base;
          }
          if (preset.model) {
            ai.apiModel = preset.model;
            var modelInput = rootElement.querySelector('[data-ai-field="apiModel"]');
            if (modelInput) modelInput.value = preset.model;
          }
          if (preset.vision) {
            ai.visionModel = preset.vision;
            Array.prototype.forEach.call(rootElement.querySelectorAll('[data-ai-field="visionModel"]'), function (input) {
              input.value = preset.vision;
            });
          }
        }
      } else if (key === 'visionModel') {
        ai.visionModel = value;
        Array.prototype.forEach.call(rootElement.querySelectorAll('[data-ai-field="visionModel"]'), function (input) {
          if (input.value !== value) input.value = value;
        });
      } else {
        ai[key] = value;
      }
      if (key === 'rememberKey') aiSaveKey();
      if (key === 'mode') applyAiModeUI();
      if (key === 'rubric') updateAiRubricHint();
      if (['mode', 'localEndpoint', 'localModel', 'provider', 'baseUrl', 'apiModel'].indexOf(key) !== -1) ai.modelConnected = false;
      updateAiSummaries();
      if (persist !== false && ai.mode !== 'server') aiSaveConfig();
    }

    function aiAddFiles(fileList) {
      Array.prototype.forEach.call(fileList || [], function (file) {
        var entry = {
          id: 'ai-file-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
          name: file.name,
          size: file.size,
          file: file,
          studentId: '',
          text: '',
          extractStatus: 'working',
          error: '',
          status: 'ready',
          result: null,
          normalized: null
        };
        entry.studentId = aiMatchStudent(file.name);
        ai.files.push(entry);
        renderAiFiles();
        aiExtract(entry);
      });
    }

    function aiEntryStatusText(entry) {
      if (entry.status === 'grading') return '批改中…';
      if (entry.status === 'written') return '已写入档案';
      if (entry.status === 'write-error') return '写入失败：' + (entry.error || '');
      if (entry.status === 'error') return '批改失败：' + (entry.error || '');
      if (entry.status === 'done') {
        return '批改完成：' + entry.normalized.totalScore + ' / ' + entry.normalized.totalMax +
          '（' + formatPercent(entry.normalized.scoreRate) + '）';
      }
      if (entry.extractStatus === 'working') return '识别中…';
      if (entry.extractStatus === 'error') return '识别失败：' + (entry.error || '');
      if (entry.extractStatus === 'ocr') return '已用视觉模型识别（' + (entry.wordCount || countEssayChars(entry.text)) + ' 字）';
      if (entry.extractStatus === 'manual') return '已手动填写文字';
      if (entry.extractStatus === 'ok') return '已识别（' + countEssayChars(entry.text) + ' 字）';
      return '待识别';
    }

    function renderAiFiles() {
      var holder = rootElement.querySelector('[data-ai-files]');
      if (!holder) return;
      holder.replaceChildren();
      var count = rootElement.querySelector('[data-ai-count]');
      if (count) count.textContent = ai.files.length ? '共 ' + ai.files.length + ' 个文件' : '';
      if (!ai.files.length) {
        holder.appendChild(el('p', 'wa-help', '尚未添加文件。文件名包含学生姓名或学号时会自动匹配，也可以在列表中手动选择学生。'));
        return;
      }
      var list = el('div', 'wa-ai-file-list');
      ai.files.forEach(function (entry) {
        if (entry.studentId && !aiStudents.some(function (student) { return student.id === entry.studentId; })) {
          entry.studentId = '';
        }
        var row = el('div', 'wa-ai-file');
        var info = el('div', 'wa-ai-file-info');
        info.appendChild(el('strong', '', entry.name));
        info.appendChild(el('span', 'wa-help', ' · ' + formatFileSize(entry.size) + ' · ' + aiEntryStatusText(entry)));
        row.appendChild(info);

        var select = document.createElement('select');
        select.setAttribute('data-ai-student', entry.id);
        var empty = document.createElement('option');
        empty.value = '';
        empty.textContent = '（未匹配学生）';
        select.appendChild(empty);
        aiStudents.forEach(function (student) {
          var option = document.createElement('option');
          option.value = student.id;
          option.textContent = (student.studentNo ? student.studentNo + ' ' : '') + student.name;
          select.appendChild(option);
        });
        select.value = entry.studentId;
        row.appendChild(select);

        var actions = el('div', 'wa-ai-file-actions');
        var edit = makeButton('编辑文字', 'wa-button wa-button-small');
        edit.setAttribute('data-ai-action', 'edit-text');
        edit.setAttribute('data-ai-id', entry.id);
        actions.appendChild(edit);
        if (entry.extractStatus === 'error') {
          var retry = makeButton('重新识别', 'wa-button wa-button-small');
          retry.setAttribute('data-ai-action', 'retry-extract');
          retry.setAttribute('data-ai-id', entry.id);
          actions.appendChild(retry);
        }
        var remove = makeButton('移除', 'wa-button wa-button-small wa-button-danger');
        remove.setAttribute('data-ai-action', 'remove-file');
        remove.setAttribute('data-ai-id', entry.id);
        actions.appendChild(remove);
        row.appendChild(actions);
        list.appendChild(row);
      });
      holder.appendChild(list);
    }

    function aiEditText(entry) {
      var modal = openModal('编辑识别文字 · ' + entry.name);
      var area = document.createElement('textarea');
      area.rows = 16;
      area.value = entry.text || '';
      modal.body.appendChild(aiLabeled('作文文字（可修改或直接粘贴）', area));
      var actions = el('div', 'wa-inline-actions');
      var save = makeButton('保存文字', 'wa-button wa-button-primary');
      save.addEventListener('click', function () {
        entry.text = area.value.trim();
        entry.extractStatus = entry.text ? 'manual' : 'error';
        entry.error = entry.text ? '' : '文字为空';
        if (!entry.studentId) entry.studentId = aiMatchStudent(entry.name);
        modal.close();
        renderAiFiles();
      });
      actions.appendChild(save);
      modal.body.appendChild(actions);
    }

    function aiResultTotal(entry) {
      return entry.normalized ? entry.normalized.totalScore + ' / ' + entry.normalized.totalMax : '—';
    }

    function aiResultHeadline(entry) {
      if (!entry.normalized) return '—';
      var text = aiResultTotal(entry) + ' · ' + formatPercent(entry.normalized.scoreRate);
      if (entry.edited) text += ' · 已人工修改';
      return text;
    }

    function aiSnapshot(entry) {
      try {
        entry.aiOriginal = JSON.parse(JSON.stringify({
          items: entry.normalized.items,
          comment: entry.normalized.comment,
          modelEssay: entry.normalized.modelEssay,
          result: entry.result
        }));
      } catch (ignore) {
        entry.aiOriginal = null;
      }
    }

    function aiRestore(entry) {
      if (!entry.aiOriginal) return;
      try {
        var snapshot = JSON.parse(JSON.stringify(entry.aiOriginal));
        entry.normalized.items = snapshot.items;
        entry.normalized.comment = snapshot.comment;
        entry.normalized.modelEssay = snapshot.modelEssay;
        entry.result = snapshot.result;
        entry.edited = false;
        if (entry.status === 'written') entry.status = 'done';
        aiRecalc(entry);
      } catch (ignore) {}
    }

    function aiRecalc(entry) {
      if (!entry.normalized) return;
      var items = entry.normalized.items || [];
      var total = 0;
      var max = 0;
      items.forEach(function (item) {
        var limit = Number(item.max) || 0;
        var score = Number(item.score);
        if (!isFinite(score)) score = 0;
        item.score = Math.max(0, Math.min(limit, Math.round(score)));
        total += item.score;
        max += limit;
      });
      entry.normalized.totalScore = total;
      entry.normalized.totalMax = max;
      entry.normalized.scoreRate = max > 0 ? total / max : 0;
    }

    function aiEditTarget(entry, path) {
      var parts = String(path || '').split('.');
      var cursor = entry;
      for (var index = 0; index < parts.length - 1; index += 1) {
        cursor = cursor[parts[index]];
        if (cursor === undefined || cursor === null) return null;
      }
      return { host: cursor, key: parts[parts.length - 1] };
    }

    function aiApplyEdit(field, commit) {
      var entry = ai.files.find(function (item) { return item.id === field.getAttribute('data-ai-id'); });
      if (!entry || !entry.normalized) return;
      var path = field.getAttribute('data-ai-edit') || '';
      var target = aiEditTarget(entry, path);
      if (!target) return;
      target.host[target.key] = field.type === 'number' ? (Number(field.value) || 0) : field.value;
      entry.edited = true;
      if (entry.status === 'written') entry.status = 'done';
      aiRecalc(entry);
      if (commit && field.type === 'number') {
        var clamped = aiEditTarget(entry, path);
        if (clamped) field.value = String(clamped.host[clamped.key]);
      }
      var scoreDisplay = rootElement.querySelector('[data-ai-score="' + entry.id + '"]');
      if (scoreDisplay) scoreDisplay.textContent = aiResultHeadline(entry);
      var writeButton = rootElement.querySelector('[data-ai-action="write-one"][data-ai-id="' + entry.id + '"]');
      if (writeButton) {
        writeButton.disabled = false;
        writeButton.textContent = '写入档案';
      }
    }

    function aiEditControl(entry, path, value, kind, label) {
      var control;
      if (kind === 'area') {
        control = document.createElement('textarea');
        control.rows = 2;
        control.value = value === undefined || value === null ? '' : String(value);
      } else {
        control = document.createElement('input');
        control.type = kind === 'number' ? 'number' : 'text';
        if (kind === 'number') control.min = '0';
        control.value = value === undefined || value === null ? '' : String(value);
      }
      control.setAttribute('data-ai-edit', path);
      control.setAttribute('data-ai-id', entry.id);
      if (label) control.setAttribute('aria-label', label);
      return control;
    }

    function aiEditLabel(labelText, control) {
      var label = el('label', 'wa-ai-edit-label');
      label.appendChild(el('span', '', labelText));
      label.appendChild(control);
      return label;
    }

    function aiBuildItemBlock(entry, editing) {
      var box = document.createElement('details');
      box.className = 'wa-ai-detail';
      box.open = editing;
      box.appendChild(el('summary', '', '评分条目（总分由条目自动求和，可逐项修改）'));
      entry.normalized.items.forEach(function (item, index) {
        var row = el('div', 'wa-ai-item');
        var head = el('div', 'wa-ai-item-head');
        head.appendChild(el('strong', '', item.name));
        if (editing) {
          var scoreInput = aiEditControl(entry, 'normalized.items.' + index + '.score', item.score, 'number', item.name + ' 得分');
          scoreInput.max = String(item.max);
          scoreInput.className = 'wa-ai-score-input';
          head.appendChild(scoreInput);
          head.appendChild(el('span', 'wa-help', '/ ' + item.max + ' 分'));
        } else {
          head.appendChild(el('span', 'wa-ai-item-score', item.score + ' / ' + item.max));
        }
        row.appendChild(head);
        if (editing) {
          row.appendChild(aiEditLabel('条目评语', aiEditControl(entry, 'normalized.items.' + index + '.comment', item.comment, 'area', item.name + ' 评语')));
          (item.issues || []).forEach(function (issue, issueIndex) {
            var issueBox = el('div', 'wa-ai-issue-edit');
            issueBox.appendChild(el('div', 'wa-ai-issue-tag', issue.subName + (issue.severity ? ' · ' + issue.severity : '') + (issue.location ? ' · ' + issue.location : '')));
            issueBox.appendChild(aiEditLabel('问题描述', aiEditControl(entry, 'normalized.items.' + index + '.issues.' + issueIndex + '.description', issue.description, 'area', '问题描述')));
            issueBox.appendChild(aiEditLabel('改进建议', aiEditControl(entry, 'normalized.items.' + index + '.issues.' + issueIndex + '.suggestion', issue.suggestion, 'area', '改进建议')));
            issueBox.appendChild(aiEditLabel('原文证据', aiEditControl(entry, 'normalized.items.' + index + '.issues.' + issueIndex + '.evidence', issue.evidence, 'text', '原文证据')));
            var del = makeButton('删除这条问题', 'wa-button wa-button-small wa-button-danger');
            del.setAttribute('data-ai-action', 'remove-issue');
            del.setAttribute('data-ai-id', entry.id);
            del.setAttribute('data-ai-item', String(index));
            del.setAttribute('data-ai-issue', String(issueIndex));
            issueBox.appendChild(del);
            row.appendChild(issueBox);
          });
        } else {
          if (item.comment) row.appendChild(el('p', 'wa-ai-line', item.comment));
          (item.issues || []).forEach(function (issue) {
            row.appendChild(el('p', 'wa-ai-line', '· ' + issue.subName + '（' + (issue.severity || '—') + (issue.location ? ' · ' + issue.location : '') + '）：' + issue.description + (issue.suggestion ? '。建议：' + issue.suggestion : '')));
          });
        }
        box.appendChild(row);
      });
      return box;
    }

    function aiBuildDiagnosisSection(box, entry, editing, key, title, fields, textOf) {
      var list = (entry.result && entry.result[key]) || [];
      box.appendChild(el('h4', '', title + '（' + list.length + '）'));
      if (!list.length) {
        box.appendChild(el('p', 'wa-help', '模型未返回。'));
        return;
      }
      list.forEach(function (item, index) {
        if (editing) {
          var row = el('div', 'wa-ai-issue-edit');
          fields.forEach(function (field) {
            row.appendChild(aiEditLabel(field.label, aiEditControl(entry, 'result.' + key + '.' + index + '.' + field.key, item[field.key], field.area ? 'area' : 'text', field.label)));
          });
          box.appendChild(row);
        } else {
          box.appendChild(el('p', 'wa-ai-line', textOf(item)));
        }
      });
    }

    function aiBuildDiagnosis(entry, editing) {
      var data = entry.result || {};
      var box = document.createElement('details');
      box.className = 'wa-ai-detail';
      box.open = editing;
      box.appendChild(el('summary', '', '诊断与修改建议（AI 原始结构，可逐项修改）'));
      aiBuildDiagnosisSection(box, entry, editing, 'style_profile', '写作风格（原文可核实）', [
        { key: 'dimension', label: '维度' },
        { key: 'observation', label: '观察', area: true },
        { key: 'evidence', label: '原文证据' }
      ], function (item) {
        return (item.dimension || '') + '：' + (item.observation || '') + (item.evidence ? '（原文：' + item.evidence + '）' : '');
      });
      aiBuildDiagnosisSection(box, entry, editing, 'highlights', '写得好的地方', [
        { key: 'quote', label: '原句' },
        { key: 'why_good', label: '好在哪里', area: true },
        { key: 'keep_reason', label: '为什么保留', area: true }
      ], function (item) {
        return '「' + (item.quote || '') + '」——' + (item.why_good || '');
      });
      aiBuildDiagnosisSection(box, entry, editing, 'revisions', '逐处修改建议', [
        { key: 'anchor', label: '对应维度' },
        { key: 'quote', label: '原句' },
        { key: 'how', label: '怎么改', area: true },
        { key: 'after', label: '改后示范', area: true }
      ], function (item) {
        return '原句：' + (item.quote || '') + ' → ' + (item.how || '') + '；示范：' + (item.after || '');
      });
      box.appendChild(el('h4', '', '一次小练习'));
      if (editing) box.appendChild(aiEditControl(entry, 'result.one_try', data.one_try, 'area', '一次小练习'));
      else box.appendChild(el('p', 'wa-ai-line', data.one_try || '（无）'));
      box.appendChild(el('h4', '', '教师备注'));
      if (editing) box.appendChild(aiEditControl(entry, 'result.teacher_note', data.teacher_note, 'area', '教师备注'));
      else box.appendChild(el('p', 'wa-ai-line', data.teacher_note || '（无）'));
      var uncertainties = data.uncertainties || [];
      if (uncertainties.length) {
        box.appendChild(el('h4', '', '无法确认项'));
        uncertainties.forEach(function (text) {
          box.appendChild(el('p', 'wa-ai-line', '· ' + text));
        });
      }
      return box;
    }

    function buildAiResultCard(entry) {
      var editing = !!entry.editing;
      var card = el('article', 'wa-ai-result');
      var head = el('div', 'wa-ai-result-head');
      head.appendChild(el('strong', '', aiStudentLabel(entry.studentId)));
      var score = el('span', 'wa-ai-score', aiResultHeadline(entry));
      score.setAttribute('data-ai-score', entry.id);
      head.appendChild(score);
      card.appendChild(head);
      card.appendChild(el('p', 'wa-help', entry.name + ' · ' + aiEntryStatusText(entry)));

      var toolbar = el('div', 'wa-inline-actions');
      var toggle = makeButton(editing ? '完成编辑' : '人工修改结果', 'wa-button wa-button-small' + (editing ? ' wa-button-primary' : ''));
      toggle.setAttribute('data-ai-action', 'toggle-edit');
      toggle.setAttribute('data-ai-id', entry.id);
      toolbar.appendChild(toggle);
      if (entry.aiOriginal) {
        var restore = makeButton('还原为 AI 原始结果', 'wa-button wa-button-small');
        restore.setAttribute('data-ai-action', 'restore-ai');
        restore.setAttribute('data-ai-id', entry.id);
        toolbar.appendChild(restore);
      }
      var write = makeButton(entry.status === 'written' ? '已写入档案' : '写入档案', 'wa-button wa-button-primary wa-button-small');
      write.setAttribute('data-ai-action', 'write-one');
      write.setAttribute('data-ai-id', entry.id);
      write.disabled = entry.status === 'written';
      toolbar.appendChild(write);
      card.appendChild(toolbar);
      if (entry.edited) card.appendChild(el('span', 'wa-ai-edited', '已人工修改；写入时按修改后的内容保存'));

      card.appendChild(aiBuildItemBlock(entry, editing));

      var comment = el('div', 'wa-ai-comment');
      comment.appendChild(el('h4', '', '评语（可直接改写）'));
      if (editing) comment.appendChild(aiEditControl(entry, 'normalized.comment', entry.normalized.comment, 'area', '评语'));
      else comment.appendChild(el('p', '', entry.normalized.comment || '（暂无评语）'));
      card.appendChild(comment);

      var essayBox = document.createElement('details');
      essayBox.className = 'wa-ai-detail';
      essayBox.open = editing;
      essayBox.appendChild(el('summary', '', '高分范文（基于该生原文，可修改）'));
      if (editing) {
        var essayArea = aiEditControl(entry, 'normalized.modelEssay', entry.normalized.modelEssay, 'area', '高分范文');
        essayArea.rows = 12;
        essayBox.appendChild(essayArea);
      } else {
        essayBox.appendChild(el('div', 'wa-ai-pre', entry.normalized.modelEssay || '（暂无范文）'));
      }
      card.appendChild(essayBox);

      card.appendChild(aiBuildDiagnosis(entry, editing));

      var issueRows = [];
      entry.normalized.items.forEach(function (item) {
        (item.issues || []).forEach(function (issue) {
          issueRows.push([item.name, issue.subName, issue.severity || '—', issue.location || '—', issue.description]);
        });
      });
      if (issueRows.length && !editing) {
        var issues = document.createElement('details');
        issues.className = 'wa-ai-detail';
        issues.appendChild(el('summary', '', '逐条问题（' + issueRows.length + ' 条，写入档案后可按维度下钻）'));
        issues.appendChild(makeTable(['条目', '子维度', '程度', '位置', '问题'], issueRows));
        card.appendChild(issues);
      }
      return card;
    }

    function renderAiResults() {
      var holder = rootElement.querySelector('[data-ai-results]');
      if (!holder) return;
      holder.replaceChildren();
      var graded = ai.files.filter(function (entry) { return !!entry.normalized; });
      if (!graded.length) {
        holder.appendChild(el('p', 'wa-help', '批改完成后在这里预览。点「人工修改结果」可直接改分数、条目评语、问题明细、总评语、范文与诊断，再写入档案。'));
        return;
      }
      graded.forEach(function (entry) {
        holder.appendChild(buildAiResultCard(entry));
      });
    }

    function aiSetProgress(text) {
      var progress = rootElement.querySelector('[data-ai-progress]');
      if (progress) progress.textContent = text || '';
    }

    function aiSetRunning(running) {
      ai.running = running;
      var button = rootElement.querySelector('[data-ai-run]');
      if (button) {
        button.disabled = running;
        button.textContent = running ? '批改中…' : '开始批改';
      }
    }

    function aiRefreshServerStatus() {
      var node = rootElement.querySelector('[data-ai-server-status]');
      if (!node || !window.aiService) return;
      window.aiService.getConfig().then(function (c) {
        node.textContent = c && c.configured
          ? '当前服务端配置：' + (c.model || '未设置模型') + ' · Key ' + (c.keyMasked || '未设置')
          : '服务端尚未配置';
      }).catch(function () { node.textContent = '无法读取服务端配置'; });
    }

    async function aiSaveToServer() {
      var msg = rootElement.querySelector('[data-ai-save]');
      if (msg) msg.textContent = '保存中…';
      try {
        if (!window.aiService) throw new Error('后端服务不可用，请确认已部署为 FunctionWeb');
        var password = String(ai.teacherPassword || '');
        if (!password) { var pwErr = new Error('请填写教师管理密码'); pwErr.code = 'PASSWORD_REQUIRED'; throw pwErr; }
        await window.aiService.saveConfig({
          baseUrl: String(ai.baseUrl || '').trim(),
          model: String(ai.apiModel || '').trim(),
          apiKey: String(ai.apiKey || '').trim(),
          visionModel: String(ai.visionModel || '').trim()
        }, password);
        ai.mode = 'server';
        ai.loaded = false;
        await aiLoad();
        if (msg) msg.textContent = '已保存到服务端，所有设备可共用。';
        aiRefreshServerStatus();
        applyAiModeUI();
        updateAiSummaries();
      } catch (err) {
        if (msg) msg.textContent = (err && err.message) ? err.message : '保存失败';
      }
    }

    async function aiTestConnection() {
      var message = rootElement.querySelector('[data-ai-test]');
      if (message) message.textContent = '检测中…';
      try {
        if (ai.mode === 'server' && window.aiService) {
          await window.aiService.testConnection();
          ai.modelConnected = true;
          if (message) message.textContent = '服务端连接正常。';
        } else if (ai.mode === 'local') {
          var base = ai.localEndpoint.replace(/\/api\/chat\/?$/, '');
          var response = await fetch(base + '/api/tags');
          if (!response.ok) throw new Error('本机模型返回 ' + response.status);
          var payload = await response.json();
          var names = (payload.models || []).map(function (item) { return item.name; });
          ai.modelConnected = true;
          if (message) message.textContent = '已连接。可用模型：' + (names.length ? names.slice(0, 10).join('、') : '（无，请先 ollama pull）');
        } else {
          await aiCall(aiConfig(), '你是连接测试助手。', '只回复 OK', null, 20000);
          ai.modelConnected = true;
          if (message) message.textContent = '外部 API 连接正常。';
        }
      } catch (error) {
        ai.modelConnected = false;
        if (message) message.textContent = error && error.message ? error.message : String(error);
      }
      updateAiSummaries();
    }

    async function aiRunBatch() {
      if (ai.running) return;
      if (!ai.taskTitle.trim()) { aiSetProgress('请先填写作文题目。'); return; }
      var queue = ai.files.filter(function (entry) { return entry.text && entry.extractStatus !== 'error'; });
      if (!queue.length) { aiSetProgress('没有可批改的文件，请先导入作文。'); return; }
      try {
        aiValidateConfig(aiConfig(), false);
      } catch (error) {
        aiSetProgress(error.message);
        return;
      }
      aiSetRunning(true);
      var done = 0;
      for (var index = 0; index < queue.length; index += 1) {
        var entry = queue[index];
        if (!entry.studentId) {
          entry.status = 'error';
          entry.error = '未匹配学生，请在列表中选择';
          renderAiFiles();
          continue;
        }
        entry.status = 'grading';
        entry.error = '';
        entry.editing = false;
        entry.edited = false;
        renderAiFiles();
        aiSetProgress('正在批改第 ' + (index + 1) + ' / ' + queue.length + ' 篇：' + entry.name);
        try {
          await aiGradeEntry(entry);
          entry.status = 'done';
          done += 1;
        } catch (error) {
          entry.status = 'error';
          entry.error = error && error.message ? error.message : String(error);
        }
        renderAiFiles();
        renderAiResults();
      }
      aiSetRunning(false);
      aiSetProgress('批改结束：成功 ' + done + ' 篇，共 ' + queue.length + ' 篇。');
    }

    async function aiWriteOne(entry) {
      try {
        await aiWriteEntry(entry);
        entry.status = 'written';
        entry.error = '';
        renderAiFiles();
        renderAiResults();
        await refresh();
        aiSetProgress('已写入档案：' + aiStudentLabel(entry.studentId));
      } catch (error) {
        entry.status = 'write-error';
        entry.error = error && error.message ? error.message : String(error);
        renderAiFiles();
        renderAiResults();
        aiSetProgress('写入失败：' + entry.error);
      }
    }

    async function aiWriteAll() {
      if (ai.running) return;
      var targets = ai.files.filter(function (entry) {
        return entry.normalized && entry.status !== 'written' && entry.studentId;
      });
      if (!targets.length) { aiSetProgress('没有可写入的批改结果。'); return; }
      var written = 0;
      for (var index = 0; index < targets.length; index += 1) {
        aiSetProgress('正在写入第 ' + (index + 1) + ' / ' + targets.length + ' 篇…');
        try {
          await aiWriteEntry(targets[index]);
          targets[index].status = 'written';
          written += 1;
        } catch (error) {
          targets[index].status = 'write-error';
          targets[index].error = error && error.message ? error.message : String(error);
        }
        renderAiFiles();
        renderAiResults();
      }
      aiSetProgress('写入结束：成功 ' + written + ' 篇，共 ' + targets.length + ' 篇。');
      if (written) {
        await refresh();
        aiSetProgress('写入结束：成功 ' + written + ' 篇，共 ' + targets.length + ' 篇。');
      }
    }

    async function showAiView() {
      await aiLoad();
      aiStudents = state.classId ? await listStudents(state.classId) : [];
      var view = rootElement.querySelector('[data-view]');
      if (!view) return;
      view.replaceChildren(buildAiView());
      applyAiModeUI();
      aiRefreshServerStatus();
      renderAiFiles();
      renderAiResults();
    }

    function updateTabs() {
      Array.prototype.forEach.call(rootElement.querySelectorAll('[data-tab]'), function (button) {
        var active = button.getAttribute('data-tab') === selectedTab;
        button.classList.toggle('wa-tab-active', active);
        button.setAttribute('aria-selected', active ? 'true' : 'false');
      });
    }

    async function refreshClasses(preserve) {
      if (!unlocked) return;
      var classes = await listClasses();
      var select = rootElement.querySelector('[data-class-select]');
      if (!select) return;
      if (!preserve || !classes.some(function (item) { return item.id === state.classId; })) {
        state.classId = classes.length ? classes[0].id : null;
      }
      select.replaceChildren();
      classes.forEach(function (item) {
        var option = el('option', '', item.name + '（' + item.studentCount + ' 人）');
        option.value = item.id;
        select.appendChild(option);
      });
      if (state.classId) select.value = state.classId;
      select.disabled = !classes.length;
      var batch = rootElement.querySelector('[data-action="students"]');
      if (batch) batch.disabled = !classes.length;
    }

    function renderShell() {
      rootElement.innerHTML = '\n        <div class="wa-shell">\n          <header class="wa-header">\n            <div class="wa-title"><strong>写作数据分析</strong><span>按班级核对真实批改记录</span></div>\n            <div class="wa-toolbar">\n              <label class="wa-class-picker"><span>班级</span><select data-class-select aria-label="切换班级"></select></label>\n              <button type="button" class="wa-button" data-action="class">新增班级</button>\n              <button type="button" class="wa-button" data-action="students">批量学生</button>\n              <button type="button" class="wa-button" data-action="import">导入</button>\n              <button type="button" class="wa-button" data-action="export">导出</button>\n              <button type="button" class="wa-button" data-action="report">导出班级报告</button>\n              <button type="button" class="wa-button wa-button-lock" data-action="lock">锁定</button>\n            </div>\n          </header>\n          <div class="wa-local-notice">本地密码不加密本地数据；导出文件也不加密。</div>\n          <div class="wa-demo-banner" data-demo-banner hidden>本班包含 demo:true 演示数据。</div>\n          <nav class="wa-tabs" aria-label="分析视图"><button type="button" data-tab="ai" aria-selected="true">AI 批改</button><button type="button" data-tab="class" aria-selected="false">班级整体</button><button type="button" data-tab="student" aria-selected="false">学生个人</button></nav>\n          <main data-view><div class="wa-loading">正在读取…</div></main>\n        </div>';
      rootElement.querySelector('[data-action="class"]').addEventListener('click', showAddClass);
      rootElement.querySelector('[data-action="students"]').addEventListener('click', showBatchStudents);
      rootElement.querySelector('[data-action="import"]').addEventListener('click', showImport);
      rootElement.querySelector('[data-action="export"]').addEventListener('click', showExport);
      rootElement.querySelector('[data-action="report"]').addEventListener('click', function (event) {
        downloadClassReport(event.currentTarget);
      });
      rootElement.querySelector('[data-action="lock"]').addEventListener('click', function () { lock(); });
      rootElement.querySelector('[data-class-select]').addEventListener('change', async function (event) {
        state.classId = event.target.value;
        state.studentId = null;
        state.search = '';
        state.page = 1;
        await showCurrentView();
      });
      Array.prototype.forEach.call(rootElement.querySelectorAll('[data-tab]'), function (button) {
        button.addEventListener('click', async function () {
          selectedTab = button.getAttribute('data-tab');
          state.page = 1;
          updateTabs();
          await showCurrentView();
        });
      });
      updateTabs();
    }

    function renderDemoBanner(analytics) {
      var banner = rootElement.querySelector('[data-demo-banner]');
      if (!banner) return;
      var visible = analytics.class.demo || analytics.summary.demoRecordCount > 0;
      banner.hidden = !visible;
      if (visible) banner.textContent = '本班含演示数据；演示记录数为 ' + analytics.summary.demoRecordCount + '。';
    }

    function renderClassStudents(analytics) {
      var holder = rootElement.querySelector('[data-student-table]');
      if (!holder) return;
      var query = state.search.trim().toLocaleLowerCase('zh-CN');
      var filtered = analytics.students.filter(function (student) {
        return !query || [student.studentNo, student.name, student.externalId].some(function (value) {
          return String(value || '').toLocaleLowerCase('zh-CN').indexOf(query) !== -1;
        });
      });
      var direction = state.direction === 'desc' ? -1 : 1;
      filtered.sort(function (a, b) {
        var av = state.sort === 'mean' || state.sort === 'median' || state.sort === 'sampleStdDev' ? a.stats[state.sort] : a[state.sort];
        var bv = state.sort === 'mean' || state.sort === 'median' || state.sort === 'sampleStdDev' ? b.stats[state.sort] : b[state.sort];
        var aEmpty = av === null || av === undefined;
        var bEmpty = bv === null || bv === undefined;
        if (aEmpty && bEmpty) return 0;
        if (aEmpty) return 1;
        if (bEmpty) return -1;
        if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * direction;
        return String(av).localeCompare(String(bv), 'zh-CN', { numeric: true }) * direction;
      });
      var pageCount = Math.max(1, Math.ceil(filtered.length / state.pageSize));
      state.page = Math.min(Math.max(1, state.page), pageCount);
      var start = (state.page - 1) * state.pageSize;
      var pageRows = filtered.slice(start, start + state.pageSize).map(function (student) {
        var open = makeButton('查看', 'wa-button wa-button-small');
        open.addEventListener('click', async function () {
          state.studentId = student.id;
          selectedTab = 'student';
          updateTabs();
          await showCurrentView();
        });
        return [
          student.studentNo, student.name, student.recordCount, formatPercent(student.recentScoreRate),
          formatPercent(student.stats.mean), formatPercent(student.stats.median), formatPercent(student.stats.sampleStdDev),
          formatDate(student.latestAt), open
        ];
      });
      holder.replaceChildren(makeTable(['学号', '姓名', '记录数', '最近得分率', '个人均值', '中位数', '样本标准差', '最近日期', '个人视图'], pageRows));
      var footer = el('div', 'wa-pagination');
      var previous = makeButton('上一页', 'wa-button wa-button-small');
      var next = makeButton('下一页', 'wa-button wa-button-small');
      previous.disabled = state.page <= 1;
      next.disabled = state.page >= pageCount;
      previous.addEventListener('click', function () { state.page -= 1; renderClassStudents(analytics); });
      next.addEventListener('click', function () { state.page += 1; renderClassStudents(analytics); });
      footer.appendChild(previous);
      footer.appendChild(el('span', '', '第 ' + state.page + ' / ' + pageCount + ' 页，共 ' + filtered.length + ' 人'));
      footer.appendChild(next);
      holder.appendChild(footer);
    }

    async function showClassView(token) {
      var analytics = await getClassAnalytics(state.classId);
      if (token !== renderToken || !unlocked) return;
      renderDemoBanner(analytics);
      var view = rootElement.querySelector('[data-view]');
      view.replaceChildren();
      view.appendChild(el('h2', 'wa-view-title', analytics.class.name + ' · 班级整体'));
      var scoreStats = analytics.summary.scoreRate;
      view.appendChild(kpiGrid([
        ['学生数', analytics.summary.studentCount],
        ['有记录学生数', analytics.summary.coveredStudentCount],
        ['未覆盖学生数', analytics.summary.uncoveredStudentCount],
        ['有效批改记录数', analytics.summary.recordCount],
        ['得分率 N', scoreStats.n],
        ['均值', formatPercent(scoreStats.mean)],
        ['中位数', formatPercent(scoreStats.median)],
        ['样本标准差', formatPercent(scoreStats.sampleStdDev)],
        ['最小值', formatPercent(scoreStats.min)],
        ['最大值', formatPercent(scoreStats.max)]
      ]));
      var chartGrid = el('div', 'wa-chart-grid');
      chartGrid.appendChild(chartSection('得分率分布', distributionChart(analytics.distribution), ['分数段', 'n'], analytics.distribution.map(function (item) {
        return [item.label, item.n];
      })));
      chartGrid.appendChild(chartSection('按任务 / 日期的得分率均值', lineChart(analytics.taskTrend), ['日期', '任务', '量规版本', 'n', '均值'], analytics.taskTrend.map(function (item) {
        return [item.date, item.taskTitle, item.rubricVersion, item.n, formatPercent(item.mean)];
      })));
      view.appendChild(chartGrid);
      view.appendChild(el('p', 'wa-help', '点击条目行右侧「查看」可下钻到该维度：查看全班在该维度上的子维度问题分布与逐条问题明细。'));
      view.appendChild(chartSection('量规条目平均得分率', itemBarChart(analytics.itemStats), ['条目', 'rubricId', '版本', '有效 n', '平均得分率', '详细问题'], analytics.itemDetails.map(function (item) {
        var btn = makeButton(item.issueCount ? ('查看 ' + item.issueCount) : '查看', 'wa-button wa-button-small');
        btn.addEventListener('click', function () { showItemDetailModal(item, 'class', analytics); });
        return [item.name, item.rubricId, item.rubricVersion, item.n, formatPercent(item.mean), btn];
      })));
      var studentPanel = el('section', 'wa-panel');
      studentPanel.appendChild(el('h3', '', '学生明细与个人平均分'));
      var controls = el('div', 'wa-table-controls');
      var search = document.createElement('input');
      search.type = 'search';
      search.placeholder = '搜索学号、姓名或 externalId';
      search.value = state.search;
      search.setAttribute('aria-label', '搜索学生');
      var sort = document.createElement('select');
      sort.setAttribute('aria-label', '学生排序字段');
      [['studentNo', '按学号'], ['name', '按姓名'], ['recordCount', '按记录数'], ['recentScoreRate', '按最近得分率'], ['mean', '按个人均值'], ['median', '按中位数'], ['sampleStdDev', '按样本标准差'], ['latestAt', '按最近日期']].forEach(function (entry) {
        var option = el('option', '', entry[1]);
        option.value = entry[0];
        sort.appendChild(option);
      });
      sort.value = state.sort;
      var directionButton = makeButton(state.direction === 'asc' ? '升序' : '降序', 'wa-button');
      search.addEventListener('input', function () {
        state.search = search.value;
        state.page = 1;
        renderClassStudents(analytics);
      });
      sort.addEventListener('change', function () { state.sort = sort.value; state.page = 1; renderClassStudents(analytics); });
      directionButton.addEventListener('click', function () {
        state.direction = state.direction === 'asc' ? 'desc' : 'asc';
        directionButton.textContent = state.direction === 'asc' ? '升序' : '降序';
        renderClassStudents(analytics);
      });
      controls.appendChild(search);
      controls.appendChild(sort);
      controls.appendChild(directionButton);
      studentPanel.appendChild(controls);
      var tableHolder = el('div', '');
      tableHolder.setAttribute('data-student-table', '');
      studentPanel.appendChild(tableHolder);
      view.appendChild(studentPanel);
      renderClassStudents(analytics);
    }

    async function showStudentView(token) {
      var students = await listStudents(state.classId);
      if (token !== renderToken || !unlocked) return;
      var view = rootElement.querySelector('[data-view]');
      view.replaceChildren();
      if (!students.length) {
        view.appendChild(emptyChart('本班暂无学生，请先批量添加学生'));
        return;
      }
      if (!students.some(function (student) { return student.id === state.studentId; })) state.studentId = students[0].id;
      var picker = el('div', 'wa-student-picker');
      var select = document.createElement('select');
      students.forEach(function (student) {
        var option = el('option', '', (student.studentNo ? student.studentNo + ' · ' : '') + student.name);
        option.value = student.id;
        select.appendChild(option);
      });
      select.value = state.studentId;
      picker.appendChild(formField('选择学生', select));
      view.appendChild(picker);
      select.addEventListener('change', async function () {
        state.studentId = select.value;
        await showCurrentView();
      });
      var analytics = await getStudentAnalytics(state.classId, state.studentId);
      if (token !== renderToken || !unlocked) return;
      renderDemoBanner({ class: analytics.class, summary: { demoRecordCount: analytics.records.filter(function (record) { return record.demo; }).length } });
      view.appendChild(el('h2', 'wa-view-title', analytics.student.name + ' · 学生个人'));
      var valueStats = analytics.summary.stats;
      view.appendChild(kpiGrid([
        ['个人 N', analytics.summary.recordCount],
        ['均值', formatPercent(valueStats.mean)],
        ['中位数', formatPercent(valueStats.median)],
        ['样本标准差', formatPercent(valueStats.sampleStdDev)],
        ['最近得分率', formatPercent(analytics.summary.recentScoreRate)],
        ['字数达标率', formatPercent(analytics.summary.wordRequirementRate)],
        ['字数有效样本', analytics.summary.wordRequirementSampleCount]
      ]));
      var trendSection = chartSection('个人得分率趋势', lineChart(analytics.trend), ['日期', '任务', 'n', '得分率'], analytics.trend.map(function (item) {
        return [item.assessedAt, item.taskTitle, item.n, formatPercent(item.mean)];
      }));
      view.appendChild(trendSection);
      view.appendChild(el('p', 'wa-help', '点击条目行右侧「查看」可下钻到该维度：查看这位学生已记录的具体写作问题（子维度、程度、位置、问题描述、原文证据与改进建议）。'));
      var itemGrid = el('div', 'wa-chart-grid');
      itemGrid.appendChild(chartSection('个人条目均值', itemBarChart(analytics.itemStats), ['条目', '量规版本', '有效 n', '平均得分率', '最近两次均值', '此前两次均值', '数值差', '详细问题'], analytics.itemDetails.map(function (item) {
        var btn = makeButton(item.issueCount ? ('查看 ' + item.issueCount) : '查看', 'wa-button wa-button-small');
        btn.addEventListener('click', function () { showItemDetailModal(item, 'student', analytics); });
        return [item.name, item.rubricVersion, item.n, formatPercent(item.mean), formatPercent(item.recentTwoMean), formatPercent(item.previousTwoMean), formatChange(item.recentTwoChange), btn];
      })));
      var radarPanel = el('section', 'wa-panel');
      radarPanel.appendChild(el('h3', '', '条目得分率雷达'));
      radarPanel.appendChild(radarChart(analytics.itemStats));
      radarPanel.appendChild(el('p', 'wa-help', '雷达轴为对应量规版本下的条目平均得分率；缺失条目不按 0 计。'));
      itemGrid.appendChild(radarPanel);
      view.appendChild(itemGrid);
      var essayRecords = analytics.records.filter(function (record) {
        return record.essayText || record.modelEssay || record.aiComment;
      });
      if (essayRecords.length) {
        var essayPanel = el('section', 'wa-panel');
        essayPanel.appendChild(el('h3', '', '作文原文、评语与高分范文'));
        essayPanel.appendChild(el('p', 'wa-help', '以下内容来自 AI 批改写入的记录。高分范文以该生原文为基础改写，只作教师讲评参考。'));
        essayRecords.forEach(function (record) {
          var box = document.createElement('details');
          box.className = 'wa-ai-detail';
          box.appendChild(el('summary', '',
            formatDate(record.assessedAt) + ' · ' + record.taskTitle +
            ' · ' + record.totalScore + ' / ' + record.totalMax));
          if (record.aiComment) {
            box.appendChild(el('h4', '', '评语'));
            box.appendChild(el('p', 'wa-ai-line', record.aiComment));
          }
          if (record.essayText) {
            box.appendChild(el('h4', '', '学生原文'));
            box.appendChild(el('div', 'wa-ai-pre', record.essayText));
          }
          if (record.modelEssay) {
            box.appendChild(el('h4', '', '高分范文（基于该生原文）'));
            box.appendChild(el('div', 'wa-ai-pre', record.modelEssay));
          }
          if (record.ai && record.ai.styleProfile && record.ai.styleProfile.length) {
            box.appendChild(el('h4', '', '写作风格（原文可核实）'));
            record.ai.styleProfile.forEach(function (item) {
              box.appendChild(el('p', 'wa-ai-line', (item.dimension || '') + '：' + (item.observation || '') + (item.evidence ? '（原文：' + item.evidence + '）' : '')));
            });
          }
          if (record.ai && record.ai.revisions && record.ai.revisions.length) {
            box.appendChild(el('h4', '', '逐处修改建议'));
            record.ai.revisions.forEach(function (item) {
              box.appendChild(el('p', 'wa-ai-line', '原句：' + (item.quote || '') + ' → ' + (item.how || '') + '；示范：' + (item.after || '')));
            });
          }
          essayPanel.appendChild(box);
        });
        view.appendChild(essayPanel);
      }
      var recordPanel = el('section', 'wa-panel');
      recordPanel.appendChild(el('h3', '', '批改记录'));
      recordPanel.appendChild(makeTable(['批改日期', '任务', '量规 / 版本', '原始分数', '满分', '得分率', '字数 / 要求', '演示'], analytics.records.map(function (record) {
        return [
          formatDate(record.assessedAt), record.taskTitle, record.rubricId + ' / ' + record.rubricVersion,
          record.totalScore, record.totalMax, formatPercent(record.scoreRate),
          (record.wordCount === null ? '—' : record.wordCount) + ' / ' + (record.wordRequirement === null ? '—' : record.wordRequirement),
          record.demo ? '是' : '否'
        ];
      })));
      view.appendChild(recordPanel);
    }

    async function showCurrentView() {
      if (!unlocked || destroyed) return;
      var token = ++renderToken;
      var view = rootElement.querySelector('[data-view]');
      if (!view) return;
      view.replaceChildren(el('div', 'wa-loading', '正在统计…'));
      var banner = rootElement.querySelector('[data-demo-banner]');
      if (banner) banner.hidden = true;
      try {
        if (selectedTab === 'ai') { await showAiView(); return; }
        if (!state.classId) {
          view.replaceChildren(emptyChart('暂无班级，请先新增班级或导入数据'));
          return;
        }
        if (selectedTab === 'student') await showStudentView(token);
        else await showClassView(token);
      } catch (error) {
        if (error.code === 'AUTH_LOCKED') return;
        if (token === renderToken) showError(error);
      }
    }

    function renderAuth() {
      if (destroyed || unlocked) return;
      renderToken += 1;
      rootElement.innerHTML = '\n        <section class="wa-auth-card">\n          <h1>写作数据分析</h1>\n          <p data-auth-intro></p>\n          <form data-auth-form>\n            <label class="wa-field"><span data-password-label>密码</span><input data-password type="password" required autocomplete="current-password"></label>\n            <label class="wa-field" data-confirm-field hidden><span>再次输入密码</span><input data-confirm type="password" autocomplete="new-password"></label>\n            <button class="wa-button wa-button-primary" type="submit" data-auth-submit></button>\n          </form>\n          <p class="wa-form-message" data-auth-message role="alert"></p>\n          <div class="wa-security-note"><strong>安全边界</strong><p>本地密码只用于界面解锁，不加密 localStorage 或宿主存储。能接触设备或调试器的人仍可能读取数据；导出文件也不加密。</p><p>正式学校部署仍需宿主服务器验证教师身份和班级权限。</p></div>\n        </section>';
      var form = rootElement.querySelector('[data-auth-form]');
      var password = rootElement.querySelector('[data-password]');
      var confirmation = rootElement.querySelector('[data-confirm]');
      var confirmField = rootElement.querySelector('[data-confirm-field]');
      var submit = rootElement.querySelector('[data-auth-submit]');
      var message = rootElement.querySelector('[data-auth-message]');
      rootElement.querySelector('[data-auth-intro]').textContent = needsSetup ? '首次使用：设置教师解锁密码（至少 8 个字符）。' : '请输入密码以查看班级和学生数据。';
      rootElement.querySelector('[data-password-label]').textContent = needsSetup ? '设置密码' : '密码';
      password.autocomplete = needsSetup ? 'new-password' : 'current-password';
      confirmation.required = needsSetup;
      confirmField.hidden = !needsSetup;
      submit.textContent = needsSetup ? '设置并解锁' : '解锁';
      if (!options.authProvider && !hasWebCrypto()) {
        message.textContent = '当前环境不支持 Web Crypto；不会降级为明文密码。请使用支持 PBKDF2-SHA-256 的现代浏览器或配置宿主 authProvider。';
        submit.disabled = true;
      }
      form.addEventListener('submit', async function (event) {
        event.preventDefault();
        submit.disabled = true;
        message.textContent = '';
        try {
          if (needsSetup) await setPassword(password.value, confirmation.value);
          await unlock(password.value);
        } catch (error) {
          message.textContent = error.message;
          submit.disabled = false;
          password.value = '';
          confirmation.value = '';
          password.focus();
        }
      });
      password.focus();
    }

    function activityHandler() { resetInactivity(); }
    function pageHideHandler() {
      if (!unlocked) return;
      unlocked = false;
      renderToken += 1;
      if (inactivityTimer) window.clearTimeout(inactivityTimer);
      inactivityTimer = null;
      state.search = '';
      state.studentId = null;
      rootElement.replaceChildren();
      notifyAuth(false);
      if (typeof authProvider.lock === 'function') {
        try { Promise.resolve(authProvider.lock()).catch(function () {}); } catch (ignore) {}
      }
    }
    function pageShowHandler() { if (!unlocked && !destroyed) renderAuth(); }
    document.addEventListener('pointerdown', activityHandler, true);
    document.addEventListener('keydown', activityHandler, true);
    document.addEventListener('touchstart', activityHandler, true);
    window.addEventListener('pagehide', pageHideHandler);
    window.addEventListener('pageshow', pageShowHandler);

    async function refresh() {
      assertUnlocked();
      await refreshClasses(true);
      await showCurrentView();
      return true;
    }

    async function destroy() {
      if (destroyed) return;
      unlocked = false;
      destroyed = true;
      renderToken += 1;
      if (inactivityTimer) window.clearTimeout(inactivityTimer);
      document.removeEventListener('pointerdown', activityHandler, true);
      document.removeEventListener('keydown', activityHandler, true);
      document.removeEventListener('touchstart', activityHandler, true);
      window.removeEventListener('pagehide', pageHideHandler);
      window.removeEventListener('pageshow', pageShowHandler);
      rootElement.remove();
      notifyAuth(false);
      if (typeof authProvider.lock === 'function') await Promise.resolve(authProvider.lock());
    }

    var api = {
      version: VERSION,
      stats: stats,
      addClass: addClass,
      addStudents: addStudents,
      addRecord: addRecord,
      listClasses: listClasses,
      listStudents: listStudents,
      getClassAnalytics: getClassAnalytics,
      getStudentAnalytics: getStudentAnalytics,
      deleteClass: deleteClass,
      deleteStudent: deleteStudent,
      deleteRecord: deleteRecord,
      validateJSON: validateJSON,
      validateCSV: validateCSV,
      importJSON: importJSON,
      importCSV: importCSV,
      exportJSON: exportJSON,
      exportCSV: exportCSV,
      exportClassReportPDF: exportClassReportPDF,
      clearDemoData: clearDemoData,
      refresh: refresh,
      setPassword: setPassword,
      unlock: unlock,
      lock: lock,
      destroy: destroy,
      isUnlocked: function () { return unlocked; },
      getNamespace: function () { return namespace; },

      // === HOST-BRIDGE（马良轻松写扩展）开始 ===
      // 允许宿主应用调用插件的 AI 批改：完整复用内部 aiGradeEntry / aiWriteEntry 逻辑。
      // 若伙伴后续升级此文件，请保留本方法。params: {classId?, studentId, text, taskTitle, grade?, wordRequirement?}
      gradeEssay: async function (params) {
        var p = params || {};
        var text = String(p.text || '').trim();
        if (!text) throw makeError('AI_EMPTY_ESSAY', '作文文字为空');
        if (!p.studentId) throw makeError('AI_NO_STUDENT', '缺少 studentId');
        await aiLoad();
        var prevClassId = state.classId;
        var prevTitle = ai.taskTitle;
        var prevGrade = ai.grade;
        var prevReq = ai.wordRequirement;
        try {
          if (p.classId) state.classId = p.classId;
          if (!state.classId) throw makeError('AI_CONFIG', '未选中班级，请先在数据分析中创建班级');
          ai.taskTitle = String(p.taskTitle || '').trim();
          if (p.grade !== undefined) ai.grade = String(p.grade);
          if (p.wordRequirement !== undefined) ai.wordRequirement = Number(p.wordRequirement) || 0;
          var entry = { studentId: p.studentId, text: text };
          await aiGradeEntry(entry);
          var rec = await aiWriteEntry(entry);
          try { await refresh(); } catch (ignore) {}
          return rec;
        } finally {
          state.classId = prevClassId;
          ai.taskTitle = prevTitle;
          ai.grade = prevGrade;
          ai.wordRequirement = prevReq;
        }
      }
      // === HOST-BRIDGE（马良轻松写扩展）结束 ===
    };

    renderAuth();
    return api;
  }

  function injectStyle() {
    if (document.getElementById('writing-analytics-style')) return;
    var style = document.createElement('style');
    style.id = 'writing-analytics-style';
    style.textContent = `
      .wa-root{--wa-green:#18794e;--wa-green-dark:#0d5a38;--wa-green-soft:#eaf6ef;--wa-line:#dce6df;--wa-text:#18352a;--wa-muted:#61756c;color:var(--wa-text);font-family:system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;font-size:14px;line-height:1.55;box-sizing:border-box;width:100%}.wa-root *{box-sizing:border-box}.wa-root button,.wa-root input,.wa-root select,.wa-root textarea{font:inherit}.wa-shell{max-width:1440px;margin:0 auto;padding:16px}.wa-header{display:flex;gap:16px;align-items:center;justify-content:space-between;background:#fff;border:1px solid var(--wa-line);border-radius:14px;padding:14px 16px}.wa-title{display:flex;flex-direction:column;min-width:170px}.wa-title strong{font-size:21px;color:var(--wa-green-dark)}.wa-title span,.wa-help{color:var(--wa-muted);font-size:13px}.wa-toolbar{display:flex;align-items:end;justify-content:flex-end;gap:8px;flex-wrap:wrap}.wa-class-picker{display:flex;flex-direction:column;gap:2px}.wa-class-picker span{font-size:12px;color:var(--wa-muted)}.wa-button{border:1px solid #b9cbc0;border-radius:8px;background:#fff;color:var(--wa-text);padding:8px 12px;cursor:pointer;white-space:nowrap}.wa-button:hover:not(:disabled){border-color:var(--wa-green);background:var(--wa-green-soft)}.wa-button:disabled{opacity:.5;cursor:not-allowed}.wa-button-primary{background:var(--wa-green);border-color:var(--wa-green);color:#fff}.wa-button-primary:hover:not(:disabled){background:var(--wa-green-dark);color:#fff}.wa-button-lock{color:#8c3026;border-color:#e2c2bc}.wa-button-small{padding:4px 9px;font-size:12px}.wa-button-quiet{border:0;background:transparent}.wa-root input,.wa-root select,.wa-root textarea{border:1px solid #b9cbc0;border-radius:8px;background:#fff;color:var(--wa-text);padding:8px 10px;max-width:100%}.wa-root input:focus,.wa-root select:focus,.wa-root textarea:focus,.wa-root button:focus{outline:3px solid rgba(24,121,78,.18);outline-offset:1px}.wa-root textarea{width:100%;resize:vertical}.wa-local-notice{margin:10px 0;color:var(--wa-muted);font-size:12px}.wa-demo-banner{padding:10px 14px;margin:10px 0;border:1px solid #b77a12;border-radius:8px;background:#fff7dc;color:#704600;font-weight:600}.wa-tabs{display:flex;gap:4px;border-bottom:1px solid var(--wa-line);margin:12px 0 16px}.wa-tabs button{border:0;background:transparent;padding:10px 18px;color:var(--wa-muted);cursor:pointer;border-bottom:3px solid transparent}.wa-tabs .wa-tab-active{color:var(--wa-green-dark);border-bottom-color:var(--wa-green);font-weight:600}.wa-view-title{font-size:20px;margin:0 0 12px}.wa-kpis{display:grid;grid-template-columns:repeat(5,minmax(120px,1fr));gap:10px;margin-bottom:14px}.wa-kpi{border:1px solid var(--wa-line);border-radius:10px;padding:12px;background:#fff;display:flex;flex-direction:column}.wa-kpi-label{font-size:12px;color:var(--wa-muted)}.wa-kpi-value{font-size:21px;color:var(--wa-green-dark);margin-top:3px}.wa-chart-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px}.wa-panel{background:#fff;border:1px solid var(--wa-line);border-radius:12px;padding:14px;margin-bottom:14px;min-width:0}.wa-panel h3{margin:0 0 10px;font-size:16px}.wa-chart{display:block;width:100%;height:auto;min-height:180px}.wa-bar{fill:#38a374}.wa-bar-track{fill:#edf2ef}.wa-item-bar{fill:#248a5c}.wa-grid-line{stroke:#e2ebe5;stroke-width:1}.wa-trend-line{fill:none;stroke:#18794e;stroke-width:3;stroke-linejoin:round;stroke-linecap:round}.wa-trend-point{fill:#fff;stroke:#18794e;stroke-width:3}.wa-svg-label{fill:#61756c;font-size:11px}.wa-svg-value{fill:#18352a;font-size:11px;font-weight:600}.wa-radar-grid{fill:none;stroke:#dce6df;stroke-width:1}.wa-radar-value{fill:rgba(24,121,78,.2);stroke:#18794e;stroke-width:2}.wa-chart-empty{padding:28px 12px;text-align:center;color:var(--wa-muted);background:#f7faf8;border-radius:8px;min-height:100px}.wa-chart-data{margin-top:8px}.wa-chart-data summary{cursor:pointer;color:var(--wa-green-dark);font-size:13px}.wa-table-wrap{overflow:auto;width:100%;margin-top:10px}.wa-table{border-collapse:collapse;width:100%;font-size:13px;white-space:nowrap}.wa-table th{background:var(--wa-green-soft);color:var(--wa-green-dark);text-align:left}.wa-table th,.wa-table td{padding:9px 10px;border-bottom:1px solid var(--wa-line)}.wa-empty-cell{text-align:center;color:var(--wa-muted);padding:24px!important}.wa-table-controls{display:flex;gap:8px;flex-wrap:wrap}.wa-table-controls input{flex:1;min-width:210px}.wa-pagination{display:flex;gap:12px;align-items:center;justify-content:flex-end;margin-top:12px;color:var(--wa-muted)}.wa-student-picker{display:flex;justify-content:flex-end;margin-bottom:10px}.wa-student-picker .wa-field{min-width:260px}.wa-field{display:flex;flex-direction:column;gap:5px;margin-bottom:12px}.wa-field>span{font-size:13px;color:var(--wa-muted)}.wa-auth-card{max-width:500px;margin:40px auto;background:#fff;border:1px solid var(--wa-line);border-radius:16px;padding:28px}.wa-auth-card h1{color:var(--wa-green-dark);margin:0 0 8px}.wa-auth-card form{margin-top:20px}.wa-auth-card input{width:100%}.wa-security-note{background:var(--wa-green-soft);border-radius:10px;padding:12px 14px;margin-top:20px;font-size:13px}.wa-security-note p{margin:6px 0}.wa-form-message{color:#a33327;min-height:22px}.wa-error{padding:16px;background:#fff0ed;color:#8c3026;border:1px solid #e2c2bc;border-radius:10px}.wa-loading{padding:36px;text-align:center;color:var(--wa-muted)}.wa-modal-backdrop{position:fixed;inset:0;background:rgba(8,28,20,.48);z-index:10000;display:flex;align-items:center;justify-content:center;padding:20px}.wa-modal{background:#fff;width:min(680px,100%);max-height:90vh;overflow:auto;border-radius:14px;padding:18px;box-shadow:0 20px 60px rgba(0,0,0,.22)}.wa-modal-heading{display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid var(--wa-line);margin-bottom:14px}.wa-modal-heading h2{margin:0 0 10px;font-size:19px}.wa-modal-body form{margin-top:12px}.wa-inline-actions{display:flex;gap:8px;margin:12px 0}.wa-import-preview{white-space:pre-wrap;word-break:break-word;max-height:300px;overflow:auto;background:#f5f8f6;border-radius:8px;padding:12px;font:12px/1.6 ui-monospace,SFMono-Regular,Consolas,monospace}.wa-hidden,[hidden]{display:none!important}
      @media(max-width:1050px){.wa-header{align-items:flex-start;flex-direction:column}.wa-toolbar{justify-content:flex-start}.wa-kpis{grid-template-columns:repeat(3,minmax(110px,1fr))}.wa-chart-grid{grid-template-columns:1fr}}
      @media(max-width:600px){.wa-shell{padding:8px}.wa-header{padding:12px}.wa-toolbar{gap:6px}.wa-toolbar .wa-button{padding:7px 9px}.wa-class-picker{width:100%}.wa-class-picker select{width:100%}.wa-kpis{grid-template-columns:repeat(2,minmax(0,1fr));gap:7px}.wa-kpi-value{font-size:18px}.wa-panel{padding:10px}.wa-table-controls>*{width:100%}.wa-pagination{justify-content:center;flex-wrap:wrap}.wa-auth-card{margin:16px auto;padding:20px}.wa-student-picker{justify-content:stretch}.wa-student-picker .wa-field{min-width:0;width:100%}.wa-chart{min-height:140px}.wa-modal-backdrop{padding:8px}}
      .wa-ai-modes{display:flex;gap:16px;flex-wrap:wrap;margin-bottom:6px}.wa-ai-mode{display:flex;align-items:center;gap:6px;font-size:13px;color:var(--wa-text)}.wa-ai-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 14px;margin-top:8px}.wa-ai-check{display:flex;gap:8px;align-items:flex-start;font-size:13px;color:var(--wa-muted);margin:2px 0 10px}.wa-ai-drop{border:2px dashed #a9c6b6;border-radius:12px;padding:20px;text-align:center;background:#f7fbf8;display:flex;flex-direction:column;gap:8px;align-items:center;margin-bottom:8px}.wa-ai-drop-active{border-color:var(--wa-green);background:var(--wa-green-soft)}.wa-ai-file-list{display:flex;flex-direction:column;gap:8px;margin-top:10px}.wa-ai-file{display:grid;grid-template-columns:minmax(0,1fr) 200px auto;gap:10px;align-items:center;border:1px solid var(--wa-line);border-radius:10px;padding:10px;background:#fbfdfb}.wa-ai-file-info{min-width:0;word-break:break-all;display:flex;flex-direction:column}.wa-ai-file-actions{display:flex;gap:6px;flex-wrap:wrap}.wa-ai-result{border:1px solid var(--wa-line);border-radius:12px;padding:14px;margin-top:12px;background:#fbfdfb}.wa-ai-result-head{display:flex;justify-content:space-between;gap:10px;align-items:baseline;flex-wrap:wrap}.wa-ai-score{color:var(--wa-green-dark);font-weight:600}.wa-ai-comment{background:#fff;border:1px solid var(--wa-line);border-radius:8px;padding:10px;margin-top:8px}.wa-ai-comment h4,.wa-ai-detail h4{margin:10px 0 4px;font-size:14px;color:var(--wa-green-dark)}.wa-ai-comment p{margin:0}.wa-ai-detail{margin-top:10px;border-top:1px solid var(--wa-line);padding-top:8px}.wa-ai-detail summary{cursor:pointer;color:var(--wa-green-dark);font-size:13px;font-weight:600}.wa-ai-pre{white-space:pre-wrap;word-break:break-word;background:#f2f7f4;border-radius:8px;padding:10px;margin:6px 0;font-size:13px;max-height:360px;overflow:auto;line-height:1.75}.wa-ai-line{margin:4px 0;font-size:13px;color:var(--wa-text)}.wa-warn{color:#a33327!important}.wa-button-danger{color:#8c3026;border-color:#e2c2bc}
      .wa-ai-fold-row{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin-bottom:14px;align-items:start}.wa-ai-fold{background:#fff;border:1px solid var(--wa-line);border-radius:12px;padding:0 14px;min-width:0}.wa-ai-fold summary{list-style:none;cursor:pointer;display:flex;align-items:center;gap:9px;padding:12px 0;flex-wrap:wrap;border-radius:8px}.wa-ai-fold summary:hover .wa-ai-fold-toggle{text-decoration:underline}.wa-ai-fold-arrow{color:var(--wa-green);transition:transform .15s;font-size:12px}.wa-ai-fold summary::-webkit-details-marker{display:none}.wa-ai-fold-arrow{color:var(--wa-green);transition:transform .15s}.wa-ai-fold[open] .wa-ai-fold-arrow{transform:rotate(90deg)}.wa-ai-fold-note{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:340px}.wa-ai-fold-status{display:inline-flex;align-items:center;gap:6px;min-width:0;font-size:12px;line-height:1.5;color:var(--wa-muted);background:#f1f3f5;border:1px solid transparent;border-radius:999px;padding:2px 10px}.wa-ai-fold-status.is-ok{background:#e9f7ef;border-color:#c4e6d2;color:#17653f}.wa-ai-fold-status.is-warn{background:#fff4d9;border-color:#eed9a4;color:#775200}.wa-ai-dot{width:7px;height:7px;border-radius:50%;background:currentColor;flex:none}.wa-ai-fold-toggle{margin-left:auto;flex:none;font-size:12px;color:var(--wa-green-dark);font-weight:600}.wa-ai-fold-body{padding:2px 0 12px;border-top:1px solid var(--wa-line)}.wa-ai-fold-inner{padding-top:10px}.wa-ai-item{border-top:1px solid var(--wa-line);padding:10px 0}.wa-ai-item:first-of-type{border-top:0}.wa-ai-item-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap}.wa-ai-item-score{color:var(--wa-green-dark);font-weight:600}.wa-ai-score-input{width:84px!important}.wa-ai-issue-edit{background:#fff;border:1px solid var(--wa-line);border-radius:8px;padding:8px 10px;margin:8px 0}.wa-ai-issue-tag{font-size:12px;color:var(--wa-green-dark);font-weight:600;margin-bottom:4px}.wa-ai-issue-edit textarea{min-height:48px}.wa-ai-edit-label{display:flex;flex-direction:column;gap:3px;margin:6px 0;font-size:12px;color:var(--wa-muted)}.wa-ai-edited{display:inline-block;background:#fff1c7;color:#684800;border:1px solid #c8952e;border-radius:999px;padding:2px 9px;font-size:12px;margin:0 0 6px}
      @media(max-width:760px){.wa-ai-grid{grid-template-columns:1fr}.wa-ai-fold-row{grid-template-columns:1fr}.wa-ai-file{grid-template-columns:1fr}.wa-ai-file select{width:100%}}
    `;
    document.head.appendChild(style);
  }

  return { version: VERSION, mount: mount, stats: stats };
}));
