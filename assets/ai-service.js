/* MaliEase Write · 全站统一 AI 服务（前端）
 * 所有 AI 调用只经此模块 → 同源后端 /api/ai/*。
 * 前端永远不持有、不读取、不存储 API Key；密钥仅存在服务端。
 */
(function () {
  function parseError(r, text) {
    let json = null;
    try { json = JSON.parse(text); } catch (e) { /* ignore */ }
    const code = (json && json.error && json.error.code) || 'HTTP';
    const message = (json && json.error && json.error.message) || 'AI 服务暂时不可用，请稍后重试';
    const err = new Error(message);
    err.code = code;
    err.status = r.status;
    return err;
  }

  async function req(path, opts) {
    let r;
    try {
      r = await fetch(path, Object.assign({ headers: {} }, opts));
    } catch (e) {
      const err = new Error('网络异常，请检查连接后重试');
      err.code = 'NETWORK';
      throw err;
    }
    const text = await r.text();
    if (!r.ok) throw parseError(r, text);
    if (!text) return {};
    try { return JSON.parse(text); } catch (e) { return { _raw: text }; }
  }

  function getConfig() {
    return req('/api/ai/config', { method: 'GET' });
  }

  function saveConfig(payload, teacherPassword) {
    return req('/api/ai/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Teacher-Password': String(teacherPassword || '') },
      body: JSON.stringify(payload || {}),
    });
  }

  function chat(messages, opts) {
    return req('/api/ai/chat-completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: messages, temperature: (opts && opts.temperature) }),
    }).then((j) => {
      if (!j || typeof j.content !== 'string') {
        const e = new Error('模型返回为空，请稍后重试');
        e.code = 'EMPTY';
        throw e;
      }
      return j.content;
    });
  }

  function testConnection() {
    return req('/api/ai/test', { method: 'POST' });
  }

  // 学生端友好提示（不暴露任何配置/密钥字眼）
  function friendlyMessage(code) {
    switch (code) {
      case 'NOT_CONFIGURED': return 'AI 反馈还没准备好，请告诉老师先配置一下～';
      case 'TIMEOUT': return 'AI 思考得有点久，请稍后再试';
      case 'NETWORK': return '网络不太通畅，请检查连接后再试';
      case 'UPSTREAM':
      case 'EMPTY':
      case 'PARSE':
      case 'HTTP': return 'AI 暂时不可用，请稍后再试或告诉老师';
      default: return 'AI 暂时不可用，请稍后再试';
    }
  }

  window.aiService = { getConfig, saveConfig, chat, testConnection, friendlyMessage };
})();
