// 观影同伴（自建网关）设置面板控制器。
export function createCompanionSettings({ fetchJson }) {
  const byId = (id) => document.getElementById(id);
  const form = byId('companionSettingsForm');
  const fields = byId('companionSettingsFields');
  const save = byId('companionSave');
  const reload = byId('companionReload');
  const feedback = byId('companionSettingsStatus');
  const statusText = byId('companionStatusText');
  const statusRefresh = byId('companionStatusRefresh');
  const inputs = {
    enabled: byId('companionEnabledInput'),
    gatewayUrl: byId('companionGatewayUrlInput'),
    gatewayToken: byId('companionGatewayTokenInput'),
    intervalSeconds: byId('companionIntervalInput'),
    videoEnabled: byId('companionVideoEnabledInput'),
    videoSeconds: byId('companionVideoSecondsInput'),
    videoHeight: byId('companionVideoHeightInput'),
    videoFps: byId('companionVideoFpsInput'),
    includeStoryboards: byId('companionIncludeStoryboardsInput'),
    enableTools: byId('companionEnableToolsInput'),
    maxToolRounds: byId('companionMaxToolRoundsInput'),
    historyTool: byId('companionHistoryToolInput'),
    captionEnabled: byId('companionCaptionEnabledInput'),
    minimaxBaseUrl: byId('companionMinimaxBaseUrlInput'),
    minimaxApiKey: byId('companionMinimaxApiKeyInput'),
    minimaxModel: byId('companionMinimaxModelInput'),
    captionMaxTokens: byId('companionCaptionMaxTokensInput')
  };
  for (const node of Object.values(inputs)) {
    if (node && node.tagName === 'INPUT') node.dataset.placeholder = node.placeholder || '';
  }
  let current = null;
  let dirty = false;
  let saving = false;

  function setFeedback(message, error = false) {
    feedback.textContent = message;
    feedback.classList.toggle('error', error);
  }

  function fillSecret(input, value) {
    if (!input) return;
    if (value === '***') {
      input.value = '';
      input.placeholder = '已配置（留空保持不变）';
    } else {
      input.value = value || '';
      input.placeholder = input.dataset.placeholder || '';
    }
  }

  function apply(settings) {
    current = settings;
    inputs.enabled.checked = Boolean(settings.enabled);
    inputs.gatewayUrl.value = settings.gatewayUrl || '';
    fillSecret(inputs.gatewayToken, settings.gatewayToken);
    inputs.intervalSeconds.value = String(settings.intervalSeconds);
    inputs.videoEnabled.checked = Boolean(settings.videoEnabled);
    inputs.videoSeconds.value = String(settings.videoSeconds);
    inputs.videoHeight.value = String(settings.videoHeight);
    inputs.videoFps.value = String(settings.videoFps);
    inputs.includeStoryboards.checked = Boolean(settings.includeStoryboards);
    inputs.enableTools.checked = Boolean(settings.enableTools);
    inputs.maxToolRounds.value = String(settings.maxToolRounds);
    inputs.historyTool.checked = Boolean(settings.historyTool);
    inputs.captionEnabled.checked = Boolean(settings.captionEnabled);
    inputs.minimaxBaseUrl.value = settings.minimaxBaseUrl || '';
    fillSecret(inputs.minimaxApiKey, settings.minimaxApiKey);
    inputs.minimaxModel.value = settings.minimaxModel || '';
    inputs.captionMaxTokens.value = String(settings.captionMaxTokens);
    fields.disabled = saving;
    save.disabled = saving;
    reload.hidden = true;
  }

  function renderStatus(status) {
    const parts = [];
    parts.push(status.enabled ? '已启用' : '未启用');
    parts.push(status.gatewayConfigured ? '网关 token 已配置' : '还没填网关 token');
    if (status.roomId) parts.push('当前房间：' + status.roomId);
    if (status.sessionId) parts.push('记忆 session：' + status.sessionId);
    if (status.notebookScope) parts.push('小本本：' + status.notebookScope);
    if (status.busy) parts.push('正在发送这一轮…');
    if (status.lastTurnAt) parts.push('上次发送：' + new Date(status.lastTurnAt).toLocaleString());
    if (status.lastSummaryAt) parts.push('上次写摘要：' + new Date(status.lastSummaryAt).toLocaleString());
    let message = parts.join(' · ');
    if (status.lastError) message += '\n最近错误：' + status.lastError;
    statusText.textContent = message;
    statusText.classList.toggle('error', Boolean(status.lastError));
  }

  async function refreshStatus() {
    try {
      const payload = await fetchJson('/api/companion/status');
      renderStatus(payload.status || {});
    } catch {
      statusText.textContent = '暂时读不到陪看状态，请确认影院服务仍在运行。';
      statusText.classList.add('error');
    }
  }

  async function refresh() {
    if (saving) return;
    setFeedback('正在读取陪看设置…');
    try {
      const payload = await fetchJson('/api/companion/settings');
      dirty = false;
      apply(payload.settings);
      setFeedback('');
    } catch (error) {
      current = null;
      fields.disabled = true;
      save.disabled = true;
      reload.hidden = false;
      setFeedback(error.message || '暂时无法读取陪看设置。', true);
    }
    await refreshStatus();
  }

  function patchFromForm() {
    const patch = {
      enabled: inputs.enabled.checked,
      gatewayUrl: inputs.gatewayUrl.value.trim(),
      intervalSeconds: inputs.intervalSeconds.valueAsNumber,
      videoEnabled: inputs.videoEnabled.checked,
      videoSeconds: inputs.videoSeconds.valueAsNumber,
      videoHeight: Number(inputs.videoHeight.value),
      videoFps: inputs.videoFps.valueAsNumber,
      includeStoryboards: inputs.includeStoryboards.checked,
      enableTools: inputs.enableTools.checked,
      maxToolRounds: inputs.maxToolRounds.valueAsNumber,
      historyTool: inputs.historyTool.checked,
      captionEnabled: inputs.captionEnabled.checked,
      minimaxBaseUrl: inputs.minimaxBaseUrl.value.trim(),
      minimaxModel: inputs.minimaxModel.value.trim(),
      captionMaxTokens: inputs.captionMaxTokens.valueAsNumber
    };
    const token = inputs.gatewayToken.value.trim();
    if (token || current?.gatewayToken !== '***') patch.gatewayToken = token;
    const mmKey = inputs.minimaxApiKey.value.trim();
    if (mmKey || current?.minimaxApiKey !== '***') patch.minimaxApiKey = mmKey;
    return patch;
  }

  form.addEventListener('input', () => {
    dirty = true;
    setFeedback('');
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (saving || !current) return;
    if (!form.reportValidity()) return;
    saving = true;
    fields.disabled = true;
    save.disabled = true;
    setFeedback('正在保存…');
    try {
      const payload = await fetchJson('/api/companion/settings', {
        method: 'POST', body: JSON.stringify(patchFromForm())
      });
      dirty = false;
      apply(payload.settings);
      setFeedback('陪看设置已保存。');
      await refreshStatus();
    } catch (error) {
      setFeedback(error.message || '保存失败，请检查填写内容。', true);
    } finally {
      saving = false;
      fields.disabled = !current ? true : false;
      save.disabled = !current;
    }
  });
  reload.addEventListener('click', () => void refresh());
  statusRefresh.addEventListener('click', () => void refreshStatus());

  return { refresh, refreshStatus };
}
