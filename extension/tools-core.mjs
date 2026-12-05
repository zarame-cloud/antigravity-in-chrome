import { DialogOpenedDuringActionError } from './cdp-session.mjs';

const MAX_SNAPSHOT_CHARS = 100_000;
const IGNORABLE_ROLES = new Set(['none', 'generic', 'InlineTextBox', 'LineBreak', 'GenericContainer']);
const IFRAME_ROLES = new Set(['Iframe', 'iframe', 'IframePresentational']);
const KEPT_AX_PROPS = new Set([
  'checked',
  'disabled',
  'focused',
  'selected',
  'expanded',
  'required',
  'readonly',
  'multiselectable',
  'pressed',
  'level',
  'url',
  'valuemin',
  'valuemax',
  'valuetext',
  'autocomplete',
  'haspopup',
  'modal',
]);

function escapeQuotes(str) {
  return String(str).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, ' ');
}

function isHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function describeExcludedIframeReason(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    return 'empty or unavailable iframe';
  }
  try {
    const proto = new URL(rawUrl).protocol;
    if (proto === 'chrome-extension:') {
      return 'extension iframe (chrome-extension://) is excluded';
    }
    if (proto === 'chrome:' || proto === 'devtools:' || proto === 'edge:') {
      return `browser internal iframe (${proto}) is excluded`;
    }
    return `non-http/https iframe (${proto}) is excluded`;
  } catch {
    return 'non-http/https iframe is excluded';
  }
}

function extractNodeAttr(domNode, attrName) {
  const attrs = domNode?.attributes;
  if (!Array.isArray(attrs)) {
    return '';
  }
  const target = attrName.toLowerCase();
  for (let i = 0; i + 1 < attrs.length; i += 2) {
    if (String(attrs[i]).toLowerCase() === target) {
      return String(attrs[i + 1] ?? '');
    }
  }
  return '';
}

function collectFrameTreeMap(frameTreeNode, outMap = new Map()) {
  if (!frameTreeNode || typeof frameTreeNode !== 'object') {
    return outMap;
  }
  const frame = frameTreeNode.frame;
  if (frame && typeof frame.id === 'string' && frame.id.length > 0) {
    outMap.set(frame.id, {
      id: frame.id,
      parentId: frame.parentId || null,
      url: typeof frame.url === 'string' ? frame.url : '',
    });
  }
  if (Array.isArray(frameTreeNode.childFrames)) {
    for (const child of frameTreeNode.childFrames) {
      collectFrameTreeMap(child, outMap);
    }
  }
  return outMap;
}

function extractAxValue(field) {
  if (!field || typeof field !== 'object') {
    return '';
  }
  if (field.value === undefined || field.value === null) {
    return '';
  }
  return String(field.value);
}

function extractAxUrl(node) {
  if (!Array.isArray(node?.properties)) {
    return '';
  }
  for (const prop of node.properties) {
    if (prop?.name === 'url' && typeof prop?.value?.value === 'string' && prop.value.value.length > 0) {
      return prop.value.value;
    }
  }
  return '';
}

function formatAxProps(node) {
  const parts = [];
  const val = extractAxValue(node.value);
  if (val.length > 0) {
    parts.push(`value="${escapeQuotes(val)}"`);
  }
  if (Array.isArray(node.properties)) {
    for (const prop of node.properties) {
      if (!prop || !KEPT_AX_PROPS.has(prop.name)) {
        continue;
      }
      const pval = prop.value?.value;
      if (pval === undefined || pval === null || pval === false || pval === '') {
        continue;
      }
      if (pval === true) {
        parts.push(prop.name);
      } else {
        parts.push(`${prop.name}="${escapeQuotes(String(pval))}"`);
      }
    }
  }
  return parts;
}

export function buildSnapshotFromAxTree(
  nodes,
  { snapshotSeq, verbose = false, childTreesByOwnerKey = null, omittedIframes = [] },
) {
  const uidMap = new Map();
  if (!Array.isArray(nodes) || nodes.length === 0) {
    return {
      text: '(Empty accessibility tree)',
      uidMap,
      nodeCount: 0,
      truncated: false,
      hasIframe: false,
    };
  }

  let seqCounter = 0;
  let hasIframe = false;
  const lines = [];
  const expandedOwnerKeys = new Set();

  function walkTree(treeNodes, startDepth, baseInheritedUrl, sessionId, ownerChain) {
    if (!Array.isArray(treeNodes) || treeNodes.length === 0) {
      return;
    }

    const byId = new Map();
    const hasParent = new Set();
    for (const node of treeNodes) {
      if (node && node.nodeId !== undefined) {
        byId.set(node.nodeId, node);
      }
    }
    for (const node of treeNodes) {
      if (Array.isArray(node?.childIds)) {
        for (const cid of node.childIds) {
          hasParent.add(cid);
        }
      }
    }

    const roots = treeNodes.filter(
      (n) => n && n.nodeId !== undefined && (!n.parentId || !byId.has(n.parentId)) && !hasParent.has(n.nodeId),
    );
    if (roots.length === 0 && treeNodes[0]) {
      roots.push(treeNodes[0]);
    }

    const visited = new Set();

    function walk(node, depth, inheritedUrl) {
      if (!node || visited.has(node.nodeId)) {
        return;
      }
      visited.add(node.nodeId);

      const role = extractAxValue(node.role) || 'unknown';
      const name = extractAxValue(node.name);
      const props = formatAxProps(node);
      const ownUrl = extractAxUrl(node);
      const effectiveUrl = ownUrl || inheritedUrl || '';
      const isIframeRole = IFRAME_ROLES.has(role);
      if (isIframeRole) {
        hasIframe = true;
      }

      const childNodes = Array.isArray(node.childIds)
        ? node.childIds.map((cid) => byId.get(cid)).filter(Boolean)
        : [];

      const isIgnored = Boolean(node.ignored);
      if (!verbose && role === 'InlineTextBox') {
        return;
      }
      const isEmptyGeneric = IGNORABLE_ROLES.has(role) && name.length === 0 && props.length === 0;
      const shouldSkip = !verbose && (isIgnored || isEmptyGeneric);

      if (shouldSkip) {
        for (const child of childNodes) {
          walk(child, depth, effectiveUrl);
        }
        return;
      }

      seqCounter += 1;
      const uid = `${snapshotSeq}_${seqCounter}`;
      if (Number.isInteger(node.backendDOMNodeId) && node.backendDOMNodeId > 0) {
        uidMap.set(uid, {
          backendDOMNodeId: node.backendDOMNodeId,
          role,
          name,
          url: effectiveUrl,
          sessionId: sessionId || null,
          ownerChain,
        });
      }

      const indent = '  '.repeat(depth);
      let line = `${indent}uid=${uid} ${role}`;
      if (name.length > 0) {
        line += ` "${escapeQuotes(name)}"`;
      }
      if (props.length > 0) {
        line += ` ${props.join(' ')}`;
      }
      lines.push(line);

      for (const child of childNodes) {
        walk(child, depth + 1, effectiveUrl);
      }

      if (isIframeRole && Number.isInteger(node.backendDOMNodeId) && childTreesByOwnerKey) {
        const ownerKey = `${sessionId || 'main'}:${node.backendDOMNodeId}`;
        if (!expandedOwnerKeys.has(ownerKey) && childTreesByOwnerKey.has(ownerKey)) {
          expandedOwnerKeys.add(ownerKey);
          const childTree = childTreesByOwnerKey.get(ownerKey);
          const nextOwnerChain = [
            ...ownerChain,
            {
              sessionId: sessionId || null,
              backendDOMNodeId: node.backendDOMNodeId,
            },
          ];
          walkTree(
            childTree.nodes,
            depth + 1,
            childTree.url || '',
            childTree.sessionId,
            nextOwnerChain,
          );
        }
      }
    }

    for (const root of roots) {
      walk(root, startDepth, baseInheritedUrl);
    }
  }

  walkTree(nodes, 0, '', null, []);

  let text = lines.join('\n');
  let truncated = false;
  if (text.length > MAX_SNAPSHOT_CHARS) {
    text =
      `${text.slice(0, MAX_SNAPSHOT_CHARS)}\n` +
      `... [Snapshot truncated at ${MAX_SNAPSHOT_CHARS} characters]`;
    truncated = true;
  }

  if (text.length === 0) {
    text = '(No visible accessibility nodes)';
  }

  if (Array.isArray(omittedIframes) && omittedIframes.length > 0) {
    const noteLines = [`Note: ${omittedIframes.length} iframe(s) were not expanded:`];
    for (const item of omittedIframes) {
      const urlPart = item?.url ? `${item.url} ` : '';
      noteLines.push(`- ${urlPart}(${item?.reason || 'unavailable'})`);
    }
    text = `${text}\n\n${noteLines.join('\n')}`;
  }

  return {
    text,
    uidMap,
    nodeCount: seqCounter,
    truncated,
    hasIframe,
  };
}

function quadTopLeft(quad) {
  if (!Array.isArray(quad) || quad.length < 8) {
    return null;
  }
  const x = Math.min(quad[0], quad[2], quad[4], quad[6]);
  const y = Math.min(quad[1], quad[3], quad[5], quad[7]);
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    return null;
  }
  return { x, y };
}

function quadCenter(quad) {
  if (!Array.isArray(quad) || quad.length < 8) {
    return null;
  }
  const x = (quad[0] + quad[2] + quad[4] + quad[6]) / 4;
  const y = (quad[1] + quad[3] + quad[5] + quad[7]) / 4;
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    return null;
  }
  return { x, y };
}

function isStaleNodeError(err) {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return (
    msg.includes('Could not find node') ||
    msg.includes('No node with given id') ||
    msg.includes('Node does not have a layout object') ||
    msg.includes('Node is detached')
  );
}

export function formatPagesList(tabs, selectedPageId = null) {
  if (!Array.isArray(tabs) || tabs.length === 0) {
    return (
      '## Pages\n' +
      '(No permitted tabs are open. Use new_page to open a tab or share one via the Antigravity in Chrome group.)'
    );
  }
  const lines = ['## Pages'];
  for (const t of tabs) {
    const owner = t.isAiOwned ? 'ai' : 'shared';
    const activeTag = t.active ? ' [active]' : '';
    const selectedTag = selectedPageId === t.tabId ? ' [selected]' : '';
    const titlePart = t.title ? ` "${escapeQuotes(t.title)}"` : '';
    lines.push(`${t.tabId}: ${t.url}${titlePart} [${owner}]${activeTag}${selectedTag}`);
  }
  return lines.join('\n');
}

export function formatOpenedPages(tabs) {
  if (!Array.isArray(tabs) || tabs.length === 0) {
    return '';
  }
  const lines = ['', '## Opened pages'];
  for (const t of tabs) {
    const titlePart = t.title ? ` "${escapeQuotes(t.title)}"` : '';
    lines.push(`${t.tabId}: ${t.url}${titlePart} [ai]`);
  }
  return lines.join('\n');
}

export function createCoreTools({ cdp, groupManager, diagnostics, overlay = null }) {
  const tabSnapshots = new Map();
  let snapshotSeqCounter = 0;

  function invalidateTabSnapshot(tabId) {
    tabSnapshots.delete(tabId);
  }

  function resolveUid(pageId, uid) {
    const snap = tabSnapshots.get(pageId);
    if (!snap || !snap.uidMap.has(uid)) {
      throw new Error(
        `Unknown or stale uid "${uid}" for pageId=${pageId}. Call take_snapshot again to obtain fresh uids.`,
      );
    }
    const entry = snap.uidMap.get(uid);
    if (!entry || !Number.isInteger(entry.backendDOMNodeId)) {
      throw new Error(
        `Element uid "${uid}" on pageId=${pageId} does not map to a DOM node. Call take_snapshot and choose an interactive element.`,
      );
    }
    return entry;
  }

  function findIframeNodesInAxTree(nodes) {
    if (!Array.isArray(nodes)) {
      return [];
    }
    return nodes.filter((n) => {
      if (!n || n.ignored) {
        return false;
      }
      const role = extractAxValue(n.role);
      return IFRAME_ROLES.has(role) && Number.isInteger(n.backendDOMNodeId) && n.backendDOMNodeId > 0;
    });
  }

  async function resolveOwnerBackendIdForFrame(pageId, parentSessionId, frameId, parentIframeNodes) {
    try {
      const ownerRes = await cdp.sendCommand(
        pageId,
        'DOM.getFrameOwner',
        { frameId },
        {
          toolName: 'take_snapshot',
          sessionId: parentSessionId,
          timeoutMs: 2_000,
          noDetachOnTimeout: true,
        },
      );
      if (Number.isInteger(ownerRes?.backendNodeId) && ownerRes.backendNodeId > 0) {
        return ownerRes.backendNodeId;
      }
    } catch {
      // Fall back to DOM.describeNode lookup below.
    }

    for (const iframeNode of parentIframeNodes) {
      try {
        const desc = await cdp.sendCommand(
          pageId,
          'DOM.describeNode',
          { backendNodeId: iframeNode.backendDOMNodeId },
          {
            toolName: 'take_snapshot',
            sessionId: parentSessionId,
            timeoutMs: 2_000,
            noDetachOnTimeout: true,
          },
        );
        if (desc?.node?.frameId === frameId) {
          return iframeNode.backendDOMNodeId;
        }
      } catch {
        // Continue checking remaining iframe elements.
      }
    }
    return null;
  }

  async function collectOopifTrees(pageId, mainNodes) {
    const childTreesByOwnerKey = new Map();
    const omittedIframes = [];
    const handledOwnerKeys = new Set();

    const mainIframeNodes = findIframeNodesInAxTree(mainNodes);
    const initialChildren = cdp.getChildSessions ? cdp.getChildSessions(pageId) : [];

    if (mainIframeNodes.length === 0 && initialChildren.length === 0) {
      return { childTreesByOwnerKey, omittedIframes };
    }

    let frameTreeMap = new Map();
    let hasAuthoritativeChildFrames = false;
    try {
      const ftRes = await cdp.sendCommand(
        pageId,
        'Page.getFrameTree',
        {},
        { toolName: 'take_snapshot', timeoutMs: 2_000, noDetachOnTimeout: true },
      );
      if (ftRes?.frameTree) {
        frameTreeMap = collectFrameTreeMap(ftRes.frameTree);
        hasAuthoritativeChildFrames = Array.isArray(ftRes.frameTree.childFrames);
      }
    } catch {
      // Frame tree lookup is best-effort.
    }

    if (hasAuthoritativeChildFrames && initialChildren.length > 0 && cdp.pruneChildSessions) {
      await cdp.pruneChildSessions(pageId, new Set(frameTreeMap.keys()));
    }

    const iframeNodesBySession = new Map([['main', mainIframeNodes]]);
    const processedSessionIds = new Set();

    // Iterative BFS so nested OOPIFs discovered via child Target.setAutoAttach are also collected.
    let progress = true;
    let passCount = 0;
    while (progress && passCount < 4) {
      progress = false;
      passCount += 1;
      const children = cdp.getChildSessions ? cdp.getChildSessions(pageId) : [];
      for (const child of children) {
        if (!child || processedSessionIds.has(child.sessionId)) {
          continue;
        }
        const parentKey = child.parentSessionId || 'main';
        if (!iframeNodesBySession.has(parentKey)) {
          continue;
        }
        processedSessionIds.add(child.sessionId);
        progress = true;

        const frameId = child.targetId || '';
        const frameMeta = frameId ? frameTreeMap.get(frameId) : null;
        const effectiveUrl =
          (isHttpUrl(child.url) ? child.url : '') ||
          (isHttpUrl(frameMeta?.url) ? frameMeta.url : '') ||
          child.url ||
          frameMeta?.url ||
          '';
        const parentIframeNodes = iframeNodesBySession.get(parentKey) ?? [];

        const ownerBackendId = frameId
          ? await resolveOwnerBackendIdForFrame(pageId, child.parentSessionId, frameId, parentIframeNodes)
          : null;
        const ownerKey = ownerBackendId !== null ? `${parentKey}:${ownerBackendId}` : null;

        if (!isHttpUrl(effectiveUrl)) {
          if (ownerKey) {
            handledOwnerKeys.add(ownerKey);
          }
          omittedIframes.push({
            url: effectiveUrl || '(no url)',
            reason: describeExcludedIframeReason(effectiveUrl),
          });
          continue;
        }

        if (ownerBackendId === null) {
          // Stale child session no longer owned by the current document.
          continue;
        }

        handledOwnerKeys.add(ownerKey);
        try {
          await cdp.ensureChildSessionInitialized(pageId, child.sessionId, 'take_snapshot');
          const childAx = await cdp.sendCommand(
            pageId,
            'Accessibility.getFullAXTree',
            {},
            { toolName: 'take_snapshot', sessionId: child.sessionId },
          );
          const childNodes = Array.isArray(childAx?.nodes) ? childAx.nodes : [];
          childTreesByOwnerKey.set(ownerKey, {
            sessionId: child.sessionId,
            frameId,
            url: effectiveUrl,
            nodes: childNodes,
            ownerBackendDOMNodeId: ownerBackendId,
            parentSessionId: child.parentSessionId || null,
          });
          iframeNodesBySession.set(child.sessionId, findIframeNodesInAxTree(childNodes));
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          omittedIframes.push({
            url: effectiveUrl,
            reason: `failed to read cross-origin iframe (${msg})`,
          });
        }
      }
    }

    // Check if any main-document Iframe node without inline AX children was neither expanded nor already noted.
    for (const iframeNode of mainIframeNodes) {
      const hasInlineChildren = Array.isArray(iframeNode.childIds) && iframeNode.childIds.length > 0;
      const ownerKey = `main:${iframeNode.backendDOMNodeId}`;
      if (hasInlineChildren || handledOwnerKeys.has(ownerKey) || childTreesByOwnerKey.has(ownerKey)) {
        continue;
      }
      let srcUrl = '';
      try {
        const desc = await cdp.sendCommand(
          pageId,
          'DOM.describeNode',
          { backendNodeId: iframeNode.backendDOMNodeId },
          { toolName: 'take_snapshot', timeoutMs: 2_000, noDetachOnTimeout: true },
        );
        const fId = desc?.node?.frameId;
        srcUrl = (fId && frameTreeMap.get(fId)?.url) || extractNodeAttr(desc?.node, 'src') || '';
      } catch {
        srcUrl = '';
      }
      if (isHttpUrl(srcUrl)) {
        omittedIframes.push({
          url: srcUrl,
          reason: 'cross-origin iframe content is not attached',
        });
      } else {
        omittedIframes.push({
          url: srcUrl || '(no url)',
          reason: describeExcludedIframeReason(srcUrl),
        });
      }
    }

    return { childTreesByOwnerKey, omittedIframes };
  }

  async function takeSnapshotInternal(pageId, verbose = false) {
    const res = await cdp.sendCommand(
      pageId,
      'Accessibility.getFullAXTree',
      {},
      { toolName: 'take_snapshot' },
    );
    const mainNodes = res?.nodes ?? [];
    const { childTreesByOwnerKey, omittedIframes } = await collectOopifTrees(pageId, mainNodes);
    snapshotSeqCounter += 1;
    const built = buildSnapshotFromAxTree(mainNodes, {
      snapshotSeq: snapshotSeqCounter,
      verbose: Boolean(verbose),
      childTreesByOwnerKey,
      omittedIframes,
    });
    tabSnapshots.set(pageId, {
      seq: snapshotSeqCounter,
      uidMap: built.uidMap,
      createdAt: Date.now(),
    });
    return built;
  }

  async function resolveNodeBoxInSession(pageId, backendDOMNodeId, sessionId, toolName, mode = 'center') {
    const pickPoint = mode === 'topLeft' ? quadTopLeft : quadCenter;

    try {
      const quadsRes = await cdp.sendCommand(
        pageId,
        'DOM.getContentQuads',
        { backendNodeId: backendDOMNodeId },
        { toolName, sessionId },
      );
      if (Array.isArray(quadsRes?.quads) && quadsRes.quads.length > 0) {
        const pt = pickPoint(quadsRes.quads[0]);
        if (pt) {
          return pt;
        }
      }
    } catch (err) {
      if (isStaleNodeError(err)) {
        throw new Error(
          `Target element is stale on pageId=${pageId}. Call take_snapshot again.`,
        );
      }
    }

    try {
      const boxRes = await cdp.sendCommand(
        pageId,
        'DOM.getBoxModel',
        { backendNodeId: backendDOMNodeId },
        { toolName, sessionId },
      );
      const quad = boxRes?.model?.content || boxRes?.model?.border;
      const pt = pickPoint(quad);
      if (pt) {
        return pt;
      }
    } catch (err) {
      if (isStaleNodeError(err)) {
        throw new Error(
          `Target element is stale on pageId=${pageId}. Call take_snapshot again.`,
        );
      }
    }

    return null;
  }

  async function resolveElementCenter(pageId, targetOrBackendId, toolName) {
    const isEntryObj = targetOrBackendId && typeof targetOrBackendId === 'object';
    const backendDOMNodeId = isEntryObj ? targetOrBackendId.backendDOMNodeId : targetOrBackendId;
    const sessionId = isEntryObj ? targetOrBackendId.sessionId ?? null : null;
    const ownerChain =
      isEntryObj && Array.isArray(targetOrBackendId.ownerChain) ? targetOrBackendId.ownerChain : [];

    // Scroll ancestor iframe(s) into view first so page coordinates remain accurate.
    for (const owner of ownerChain) {
      try {
        await cdp.sendCommand(
          pageId,
          'DOM.scrollIntoViewIfNeeded',
          { backendNodeId: owner.backendDOMNodeId },
          { toolName, sessionId: owner.sessionId ?? null },
        );
      } catch (err) {
        if (isStaleNodeError(err)) {
          throw new Error(
            `Parent iframe is no longer attached or visible on pageId=${pageId}. Call take_snapshot again.`,
          );
        }
      }
    }

    try {
      await cdp.sendCommand(
        pageId,
        'DOM.scrollIntoViewIfNeeded',
        { backendNodeId: backendDOMNodeId },
        { toolName, sessionId },
      );
    } catch (err) {
      if (isStaleNodeError(err)) {
        throw new Error(
          `Target element is no longer attached or visible on pageId=${pageId}. Call take_snapshot again.`,
        );
      }
    }

    const pt = await resolveNodeBoxInSession(pageId, backendDOMNodeId, sessionId, toolName, 'center');
    if (!pt) {
      throw new Error(
        `Could not determine clickable coordinates for element on pageId=${pageId}. The element may be hidden or zero-sized.`,
      );
    }

    if (ownerChain.length === 0) {
      return pt;
    }

    let offsetX = 0;
    let offsetY = 0;
    for (const owner of ownerChain) {
      const origin = await resolveNodeBoxInSession(
        pageId,
        owner.backendDOMNodeId,
        owner.sessionId ?? null,
        toolName,
        'topLeft',
      );
      if (!origin) {
        throw new Error(
          `Could not determine iframe viewport offset on pageId=${pageId}. Call take_snapshot again.`,
        );
      }
      offsetX += origin.x;
      offsetY += origin.y;
    }

    return {
      x: pt.x + offsetX,
      y: pt.y + offsetY,
    };
  }

  async function resolveElementLinkHref(pageId, entry) {
    if (!Number.isInteger(entry?.backendDOMNodeId)) {
      return '';
    }
    const role = String(entry?.role || '').toLowerCase();
    // Skip DOM roundtrip for obvious non-link controls unless AX tree carried a URL.
    if (!entry?.url && (role === 'button' || role === 'textbox' || role === 'checkbox' || role === 'radio' || role === 'combobox')) {
      return '';
    }
    const sessionId = entry?.sessionId ?? null;
    let objId = null;
    try {
      const resolved = await cdp.sendCommand(
        pageId,
        'DOM.resolveNode',
        { backendNodeId: entry.backendDOMNodeId },
        { toolName: 'click', sessionId, timeoutMs: 1_500, noDetachOnTimeout: true },
      );
      objId = resolved?.object?.objectId ?? null;
      if (!objId) {
        return entry?.url || '';
      }
      const res = await cdp.sendCommand(
        pageId,
        'Runtime.callFunctionOn',
        {
          objectId: objId,
          functionDeclaration: `function() {
            const el = this.nodeType === 1 ? this : this.parentElement;
            const link = el && typeof el.closest === 'function' ? el.closest('a[href], area[href]') : null;
            if (!link || typeof link.href !== 'string') return { hasLink: false, href: '', opensNewTab: false };
            const target = String(link.getAttribute('target') || '').trim().toLowerCase();
            const opensNewTab = target.length > 0 && target !== '_self' && target !== '_parent' && target !== '_top';
            return { hasLink: true, href: link.href, opensNewTab };
          }`,
          returnByValue: true,
        },
        { toolName: 'click', sessionId, timeoutMs: 1_500, noDetachOnTimeout: true },
      );
      const val = res?.result?.value;
      if (val && typeof val === 'object') {
        return val.opensNewTab ? String(val.href || '') : '';
      }
      if (typeof val === 'string' && val.length > 0) {
        return val;
      }
      return entry?.url || '';
    } catch {
      return entry?.url || '';
    } finally {
      if (objId) {
        await cdp.releaseObjectsBestEffort(pageId, [objId], sessionId);
      }
    }
  }

  async function listPages(args = {}) {
    const state = await groupManager.getGroupState();
    const browserInfo = groupManager.getConnectedBrowser?.() ?? null;
    const browserName = browserInfo?.name || 'Unknown';
    const browserSuffix = browserInfo?.exe ? ` (${browserInfo.exe})` : '';
    let text = `Browser: ${browserName}${browserSuffix}\n${formatPagesList(
      state.tabs,
      groupManager.getSelectedPageId?.() ?? null,
    )}`;

    if (args?.includeDiagnostics === true) {
      const [logs, testConfig] = await Promise.all([
        diagnostics.getEntries(args.diagnosticsLimit ?? 100),
        diagnostics.getTestConfig(),
      ]);
      const diagPayload = {
        browser: browserInfo ?? { name: 'Unknown', exe: '' },
        attachedTabIds: cdp.getAttachedTabIds(),
        testConfig,
        logCount: logs.length,
        logs,
      };
      text += `\n\n## Diagnostics\n${JSON.stringify(diagPayload, null, 2)}`;
    }

    return {
      content: [{ type: 'text', text }],
    };
  }

  async function newPage(args = {}) {
    const res = await groupManager.createAiTab({
      url: args.url,
      background: args.background === undefined ? true : Boolean(args.background),
      timeoutMs: args.timeout,
      requestId: args.requestId,
    });
    if (!res?.ok) {
      return {
        isError: true,
        content: [{ type: 'text', text: res?.error || 'Failed to open new page.' }],
      };
    }
    const state = await groupManager.getGroupState();
    const header = `Opened pageId=${res.tabId}: ${res.url} (status=${res.status})`;
    return {
      content: [
        {
          type: 'text',
          text: `${header}\n\n${formatPagesList(state.tabs, groupManager.getSelectedPageId?.() ?? null)}`,
        },
      ],
    };
  }

  async function takeSnapshot(args = {}) {
    const pageId = args.pageId;
    return await cdp.enqueueTab(pageId, async () => {
      const built = await takeSnapshotInternal(pageId, Boolean(args.verbose));
      return {
        content: [{ type: 'text', text: built.text }],
      };
    });
  }

  async function click(args = {}) {
    const pageId = args.pageId;
    const uid = args.uid;
    const dblClick = Boolean(args.dblClick);
    const includeSnapshot = Boolean(args.includeSnapshot);

    return await cdp.enqueueTab(pageId, async () => {
      await cdp.assertBoundary(pageId, 'click');
      cdp.assertNoOpenDialog(pageId, 'click');
      await cdp.ensureAttached(pageId, 'click');

      const entry = resolveUid(pageId, uid);
      const pt = await resolveElementCenter(pageId, entry, 'click');
      const expectedUrl = await resolveElementLinkHref(pageId, entry);

      const actionHandle = await groupManager.beginAiAction(pageId, { expectedUrl });
      let dialogOpenedErr = null;
      const dispatchClickInput = async () => {
        if (overlay) {
          await overlay.moveBeforeAction(pageId, pt.x, pt.y);
          await overlay.showClick(pageId, pt.x, pt.y, dblClick);
        }
        await cdp.sendCommand(
          pageId,
          'Input.dispatchMouseEvent',
          { type: 'mouseMoved', x: pt.x, y: pt.y, button: 'none', buttons: 0 },
          { toolName: 'click', raceWithDialog: true },
        );
        await cdp.sendCommand(
          pageId,
          'Input.dispatchMouseEvent',
          { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', buttons: 1, clickCount: 1 },
          { toolName: 'click', raceWithDialog: true },
        );
        await cdp.sendCommand(
          pageId,
          'Input.dispatchMouseEvent',
          { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', buttons: 0, clickCount: 1 },
          { toolName: 'click', raceWithDialog: true },
        );
        if (dblClick) {
          await cdp.sendCommand(
            pageId,
            'Input.dispatchMouseEvent',
            { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', buttons: 1, clickCount: 2 },
            { toolName: 'click', raceWithDialog: true },
          );
          await cdp.sendCommand(
            pageId,
            'Input.dispatchMouseEvent',
            { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', buttons: 0, clickCount: 2 },
            { toolName: 'click', raceWithDialog: true },
          );
        }
      };

      try {
        if (overlay?.withStopButtonLocked) {
          await overlay.withStopButtonLocked(pageId, dispatchClickInput);
        } else {
          await dispatchClickInput();
        }
      } catch (err) {
        if (err instanceof DialogOpenedDuringActionError) {
          dialogOpenedErr = err;
        } else {
          throw err;
        }
      } finally {
        if (!dialogOpenedErr) {
          const waitBudgetMs = expectedUrl ? 500 : 60;
          const stepMs = expectedUrl ? 50 : 60;
          let waited = 0;
          while (waited < waitBudgetMs) {
            await new Promise((r) => setTimeout(r, stepMs));
            waited += stepMs;
            await groupManager.scanForActionOpenedTabs?.(actionHandle);
            await groupManager.waitForPendingAdoptions?.(actionHandle);
            if (actionHandle.adoptedTabIds.size > 0 && waited >= 150) {
              break;
            }
          }
          await groupManager.waitForPendingAdoptions?.(actionHandle);
        }
        await groupManager.endAiAction(actionHandle);
      }

      if (dialogOpenedErr) {
        return {
          content: [{ type: 'text', text: dialogOpenedErr.message }],
        };
      }

      await groupManager.waitForPendingAdoptions?.(actionHandle);
      const opened = await groupManager.collectAdoptedTabs(actionHandle);
      let text = `${dblClick ? 'Double-clicked' : 'Clicked'} uid=${uid} at (${Math.round(pt.x)}, ${Math.round(pt.y)}) on pageId=${pageId}.`;
      text += formatOpenedPages(opened);

      if (includeSnapshot) {
        const snap = await takeSnapshotInternal(pageId, false);
        text += `\n\n## Snapshot\n${snap.text}`;
      }

      return {
        content: [{ type: 'text', text }],
      };
    });
  }

  async function takeScreenshot(args = {}) {
    const pageId = args.pageId;
    const format = args.format ?? 'jpeg';
    const quality = args.quality;

    return await cdp.enqueueTab(pageId, async () => {
      const boundary = await cdp.assertBoundary(pageId, 'take_screenshot');
      cdp.assertNoOpenDialog(pageId, 'take_screenshot');

      if (boundary.windowState === 'minimized') {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text:
                `take_screenshot rejected: the Chrome window containing pageId=${pageId} is currently minimized. ` +
                'Next step: Restore the Chrome window from minimized state, or use take_snapshot for text/DOM inspection.',
            },
          ],
        };
      }

      await cdp.ensureAttached(pageId, 'take_screenshot');

      const cfg = await diagnostics.getTestConfig();
      const params = {
        format,
        captureBeyondViewport: false,
      };
      if (format !== 'png') {
        params.quality = typeof quality === 'number' ? quality : 80;
      }

      const runCapture = () =>
        cdp.sendCommand(pageId, 'Page.captureScreenshot', params, {
          toolName: 'take_screenshot',
          timeoutMs: cfg.screenshotTimeoutMs,
        });

      let res;
      try {
        res = overlay ? await overlay.withHiddenForScreenshot(pageId, runCapture) : await runCapture();
      } catch (err) {
        if (err?.code === 'CDP_TIMEOUT') {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text:
                  `${err.message} ` +
                  'Next step: Screenshot capture cannot complete while the browser window is covered by other windows or the display is off/locked. ' +
                  'Move the browser window to a visible position on an active display, or use take_snapshot for text/DOM inspection.',
              },
            ],
          };
        }
        throw err;
      }

      if (!res || typeof res.data !== 'string' || res.data.length === 0) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Page.captureScreenshot returned empty image data for pageId=${pageId}.` }],
        };
      }

      const mimeType = format === 'png' ? 'image/png' : format === 'webp' ? 'image/webp' : 'image/jpeg';
      return {
        content: [
          {
            type: 'text',
            text: `Captured viewport screenshot of pageId=${pageId} (${format}).`,
          },
          {
            type: 'image',
            data: res.data,
            mimeType,
          },
        ],
      };
    });
  }

  async function evaluateScript(args = {}) {
    const pageId = args.pageId;
    const fnSource = args.function;
    const argUids = Array.isArray(args.args) ? args.args : [];
    const customTimeoutMs =
      Number.isInteger(args.timeout) && args.timeout > 0 ? Math.min(args.timeout, 60_000) : undefined;

    return await cdp.enqueueTab(pageId, async () => {
      await cdp.assertBoundary(pageId, 'evaluate_script', { requireAiOwned: true });
      cdp.assertNoOpenDialog(pageId, 'evaluate_script');

      const resolvedObjectIds = [];
      let globalObjId = null;

      try {
        const globalEval = await cdp.sendCommand(
          pageId,
          'Runtime.evaluate',
          { expression: 'globalThis', returnByValue: false },
          { toolName: 'evaluate_script', requireAiOwned: true },
        );
        globalObjId = globalEval?.result?.objectId;
        if (!globalObjId) {
          throw new Error(`Failed to acquire execution context globalThis on pageId=${pageId}.`);
        }

        const callArgs = [];
        for (const uid of argUids) {
          const entry = resolveUid(pageId, uid);
          if (entry.sessionId) {
            throw new Error(
              `evaluate_script does not support element uid "${uid}" inside a cross-origin iframe on pageId=${pageId}.`,
            );
          }
          const resolved = await cdp.sendCommand(
            pageId,
            'DOM.resolveNode',
            { backendNodeId: entry.backendDOMNodeId },
            { toolName: 'evaluate_script', requireAiOwned: true },
          );
          const objId = resolved?.object?.objectId;
          if (!objId) {
            throw new Error(`Could not resolve uid "${uid}" to a JS object on pageId=${pageId}. Call take_snapshot again.`);
          }
          resolvedObjectIds.push(objId);
          callArgs.push({ objectId: objId });
        }

        const cleanedFn = String(fnSource).trim().replace(/;+\s*$/, '');
        let evalRes;
        try {
          evalRes = await cdp.sendCommand(
            pageId,
            'Runtime.callFunctionOn',
            {
              objectId: globalObjId,
              functionDeclaration: cleanedFn,
              arguments: callArgs,
              awaitPromise: true,
              returnByValue: true,
            },
            {
              toolName: 'evaluate_script',
              requireAiOwned: true,
              timeoutMs: customTimeoutMs,
              raceWithDialog: true,
            },
          );
        } catch (err) {
          if (err instanceof DialogOpenedDuringActionError) {
            return {
              content: [{ type: 'text', text: err.message }],
            };
          }
          throw err;
        }

        if (evalRes?.exceptionDetails) {
          const exc = evalRes.exceptionDetails;
          const desc =
            exc.exception?.description ||
            exc.exception?.value ||
            exc.text ||
            'JavaScript exception during evaluate_script.';
          return {
            isError: true,
            content: [{ type: 'text', text: `evaluate_script exception: ${desc}` }],
          };
        }

        const r = evalRes?.result;
        let outText;
        if (r && Object.prototype.hasOwnProperty.call(r, 'value')) {
          outText = typeof r.value === 'string' ? r.value : JSON.stringify(r.value, null, 2);
        } else if (r?.type === 'undefined') {
          outText = 'undefined';
        } else {
          outText = String(r?.description ?? r?.type ?? 'undefined');
        }

        return {
          content: [{ type: 'text', text: outText }],
        };
      } finally {
        const toRelease = [...resolvedObjectIds];
        if (globalObjId) {
          toRelease.push(globalObjId);
        }
        await cdp.releaseObjectsBestEffort(pageId, toRelease);
      }
    });
  }

  async function endSession() {
    const res = await cdp.detachAll('end_session');
    const detachedCount = typeof res === 'number' ? res : res.detachedCount;
    const kept = Array.isArray(res?.keptForDialogTabIds) ? res.keptForDialogTabIds : [];
    let text = `Ended debugging session (detached ${detachedCount} tab${detachedCount === 1 ? '' : 's'}).`;
    if (kept.length > 0) {
      text +=
        ` Kept pageId=[${kept.join(', ')}] attached because a JavaScript dialog is currently open. ` +
        'Call handle_dialog to resolve the dialog, then call end_session again.';
    } else {
      text += ' The browser banner will disappear shortly.';
    }
    return {
      content: [{ type: 'text', text }],
    };
  }

  const handlers = {
    list_pages: listPages,
    new_page: newPage,
    take_snapshot: takeSnapshot,
    click,
    take_screenshot: takeScreenshot,
    evaluate_script: evaluateScript,
    end_session: endSession,
  };

  return {
    handlers,
    invalidateTabSnapshot,
    helpers: {
      resolveUid,
      resolveElementCenter,
      takeSnapshotInternal,
      isStaleNodeError,
    },
  };
}
