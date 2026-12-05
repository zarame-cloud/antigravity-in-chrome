const GROUP_TITLE = 'Antigravity in Chrome';
const GROUP_COLOR = 'cyan';
const TAB_GROUP_ID_NONE = chrome.tabGroups?.TAB_GROUP_ID_NONE ?? -1;

const activeTitleEl = document.getElementById('active-title');
const activeUrlEl = document.getElementById('active-url');
const activeHintEl = document.getElementById('active-hint');
const toggleBtn = document.getElementById('toggle-active-btn');
const visibleCountEl = document.getElementById('visible-count');
const visibleListEl = document.getElementById('visible-list');
const nmStatusEl = document.getElementById('nm-status');
const attachedCountEl = document.getElementById('attached-count');
const endSessionBtn = document.getElementById('end-session-btn');
const toggleDiagBtn = document.getElementById('toggle-diag-btn');
const copyDiagBtn = document.getElementById('copy-diag-btn');
const clearDiagBtn = document.getElementById('clear-diag-btn');
const diagStatusEl = document.getElementById('diag-status');
const diagBoxEl = document.getElementById('diag-box');
const stopBannerEl = document.getElementById('stop-banner');
const resumeBtn = document.getElementById('resume-btn');
const conflictBannerEl = document.getElementById('conflict-banner');
const conflictDescEl = document.getElementById('conflict-desc');

let currentActiveTab = null;
let currentActiveInGroup = false;
let lastPopupStatus = null;

function isHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

async function getNormalAgyGroups(windowId, managedIds = null) {
  const queryInfo = { title: GROUP_TITLE };
  if (typeof windowId === 'number') {
    queryInfo.windowId = windowId;
  }
  const [groups, normalWindows] = await Promise.all([
    chrome.tabGroups.query(queryInfo),
    chrome.windows.getAll({ windowTypes: ['normal'] }),
  ]);
  const normalWinIds = new Set(normalWindows.map((w) => w.id));
  return groups.filter((g) => {
    if (g.title !== GROUP_TITLE || !normalWinIds.has(g.windowId)) {
      return false;
    }
    if (managedIds instanceof Set) {
      return managedIds.has(g.id);
    }
    return true;
  });
}

async function addTabToAgyGroup(tab) {
  const managedIds = Array.isArray(lastPopupStatus?.managedGroupIds)
    ? new Set(lastPopupStatus.managedGroupIds)
    : null;
  const groups = await getNormalAgyGroups(tab.windowId, managedIds);
  let groupId;
  if (groups.length > 0) {
    groupId = groups[0].id;
    await chrome.tabs.group({ tabIds: tab.id, groupId });
    if (groups[0].color !== GROUP_COLOR || groups[0].title !== GROUP_TITLE) {
      await chrome.tabGroups.update(groupId, { title: GROUP_TITLE, color: GROUP_COLOR }).catch(() => {});
    }
  } else {
    groupId = await chrome.tabs.group({
      tabIds: tab.id,
      createProperties: { windowId: tab.windowId },
    });
    await chrome.tabGroups.update(groupId, {
      title: GROUP_TITLE,
      color: GROUP_COLOR,
    });
  }
  await chrome.runtime.sendMessage({ type: 'popupGroupAction', windowId: tab.windowId, groupId, tabId: tab.id }).catch(() => {});
}

async function removeTabFromAgyGroup(tabId) {
  await chrome.tabs.ungroup(tabId);
}

async function refreshDiagnostics() {
  try {
    const status = await chrome.runtime.sendMessage({ type: 'getPopupStatus' });
    lastPopupStatus = status;
    const browserName = status?.browser?.name && status.browser.name !== 'Unknown' ? status.browser.name : '';
    if (status?.hostConflict) {
      const rawOther = status.hostConflict.activeBrowser?.name;
      const otherName =
        rawOther && rawOther !== 'Unknown' && rawOther !== 'another browser'
          ? rawOther
          : 'ほかのブラウザ';
      nmStatusEl.textContent = '競合中';
      nmStatusEl.className = 'badge warn';
      conflictDescEl.textContent = `${otherName} が既に接続中のため、このブラウザは待機しています。同時に接続できるのは 1 つのブラウザのみです。`;
      conflictBannerEl.classList.add('visible');
    } else {
      conflictBannerEl.classList.remove('visible');
      if (status?.nativeConnected) {
        nmStatusEl.textContent = browserName ? `接続中 (${browserName})` : '接続中';
        nmStatusEl.className = 'badge ok';
      } else {
        nmStatusEl.textContent = '未接続';
        nmStatusEl.className = 'badge warn';
      }
    }
    if (status?.stoppedByUser) {
      stopBannerEl.classList.add('visible');
    } else {
      stopBannerEl.classList.remove('visible');
    }
    const attached = Array.isArray(status?.attachedTabIds) ? status.attachedTabIds : [];
    attachedCountEl.textContent = String(attached.length);
    const logs = Array.isArray(status?.logs) ? status.logs : [];
    diagStatusEl.textContent = `記録件数: ${logs.length}件`;
    diagBoxEl.textContent = JSON.stringify(
      {
        nativeConnected: Boolean(status?.nativeConnected),
        browser: status?.browser ?? null,
        stoppedByUser: Boolean(status?.stoppedByUser),
        hostConflict: status?.hostConflict ?? null,
        attachedTabIds: attached,
        aiTabIds: status?.aiTabIds ?? [],
        testConfig: status?.testConfig ?? null,
        logs,
      },
      null,
      2,
    );
  } catch {
    nmStatusEl.textContent = 'SW停止';
    nmStatusEl.className = 'badge warn';
  }
}

async function render() {
  await refreshDiagnostics();
  const managedIds = Array.isArray(lastPopupStatus?.managedGroupIds)
    ? new Set(lastPopupStatus.managedGroupIds)
    : null;
  const [activeTabs, normalWindows, agyGroups, allTabs] = await Promise.all([
    chrome.tabs.query({ active: true, currentWindow: true }),
    chrome.windows.getAll({ windowTypes: ['normal'] }),
    getNormalAgyGroups(undefined, managedIds),
    chrome.tabs.query({}),
  ]);

  const normalWinIds = new Set(normalWindows.map((w) => w.id));
  const agyGroupIds = new Set(agyGroups.map((g) => g.id));

  currentActiveTab = activeTabs[0] ?? null;
  const activeUrl = currentActiveTab?.url || currentActiveTab?.pendingUrl || '';
  const activeInNormalWin = Boolean(currentActiveTab && normalWinIds.has(currentActiveTab.windowId));
  const activeIsHttp = isHttpUrl(activeUrl);
  currentActiveInGroup = Boolean(
    currentActiveTab &&
      currentActiveTab.groupId !== TAB_GROUP_ID_NONE &&
      agyGroupIds.has(currentActiveTab.groupId),
  );

  if (!currentActiveTab) {
    activeTitleEl.textContent = 'アクティブなタブがありません';
    activeUrlEl.textContent = '';
    toggleBtn.disabled = true;
    toggleBtn.textContent = 'タブをAgyグループ化';
    toggleBtn.classList.remove('remove');
    activeHintEl.textContent = '';
  } else {
    activeTitleEl.textContent = currentActiveTab.title || activeUrl || '(無題)';
    activeUrlEl.textContent = activeUrl;
    if (currentActiveInGroup) {
      toggleBtn.disabled = false;
      toggleBtn.textContent = 'Agyグループから解除';
      toggleBtn.classList.add('remove');
      activeHintEl.textContent = 'このタブは現在 AI から閲覧・操作可能です。';
    } else if (!activeInNormalWin || !activeIsHttp) {
      toggleBtn.disabled = true;
      toggleBtn.textContent = 'タブをAgyグループ化';
      toggleBtn.classList.remove('remove');
      activeHintEl.textContent = '通常ウィンドウの http/https タブのみ共有できます。';
    } else {
      toggleBtn.disabled = false;
      toggleBtn.textContent = 'タブをAgyグループ化';
      toggleBtn.classList.remove('remove');
      activeHintEl.textContent = 'クリックすると「Antigravity in Chrome」グループへ共有します。';
    }
  }

  const visibleTabs = allTabs.filter(
    (t) => typeof t.id === 'number' && agyGroupIds.has(t.groupId),
  );
  visibleCountEl.textContent = `${visibleTabs.length}件`;
  visibleListEl.textContent = '';

  if (visibleTabs.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = '現在 AI から見えているタブはありません。';
    visibleListEl.appendChild(empty);
  } else {
    for (const tab of visibleTabs) {
      const row = document.createElement('div');
      row.className = 'item';

      const meta = document.createElement('div');
      meta.className = 'item-meta';

      const titleEl = document.createElement('div');
      titleEl.className = 'item-title';
      titleEl.textContent = tab.title || tab.url || '(無題)';

      const urlEl = document.createElement('div');
      urlEl.className = 'item-url';
      urlEl.textContent = tab.url || tab.pendingUrl || '';

      meta.appendChild(titleEl);
      meta.appendChild(urlEl);

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'item-remove';
      removeBtn.textContent = '解除';
      removeBtn.addEventListener('click', () => {
        void removeTabFromAgyGroup(tab.id).then(render);
      });

      row.appendChild(meta);
      row.appendChild(removeBtn);
      visibleListEl.appendChild(row);
    }
  }
}

toggleBtn.addEventListener('click', async () => {
  if (!currentActiveTab || toggleBtn.disabled) {
    return;
  }
  toggleBtn.disabled = true;
  try {
    if (currentActiveInGroup) {
      await removeTabFromAgyGroup(currentActiveTab.id);
    } else {
      await addTabToAgyGroup(currentActiveTab);
    }
  } finally {
    await render();
  }
});

endSessionBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'endSession' }).catch(() => {});
  await refreshDiagnostics();
});

resumeBtn.addEventListener('click', async () => {
  resumeBtn.disabled = true;
  try {
    await chrome.runtime.sendMessage({ type: 'resumeFromStop' }).catch(() => {});
  } finally {
    resumeBtn.disabled = false;
    await render();
  }
});

toggleDiagBtn.addEventListener('click', () => {
  const isOpen = diagBoxEl.classList.toggle('open');
  toggleDiagBtn.textContent = isOpen ? '隠す' : '表示';
});

copyDiagBtn.addEventListener('click', async () => {
  await refreshDiagnostics();
  try {
    await navigator.clipboard.writeText(diagBoxEl.textContent || '');
    diagStatusEl.textContent = '診断ログをクリップボードへコピーしました。';
  } catch {
    diagStatusEl.textContent = 'クリップボードへのコピーに失敗しました。';
  }
});

clearDiagBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'clearDiagnostics' }).catch(() => {});
  await refreshDiagnostics();
});

chrome.tabs.onUpdated.addListener(() => void render());
chrome.tabs.onRemoved.addListener(() => void render());
chrome.tabGroups.onUpdated.addListener(() => void render());
chrome.tabGroups.onRemoved.addListener(() => void render());
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'popupStatusChanged') {
    void refreshDiagnostics();
  }
});

void render();
