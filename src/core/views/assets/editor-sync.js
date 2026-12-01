(function () {
  'use strict';

  function init() {
    var bar = document.getElementById('presence-bar');
    if (!bar || bar.dataset.cmsEditorSyncBound === '1') return;
    bar.dataset.cmsEditorSyncBound = '1';
    bindSync(bar);
    bindPresence(bar);
  }

  function bindPresence(bar) {
    var pageId = bar.dataset.pageId;
    var currentUserId = bar.dataset.userId;
    var userAvatar = bar.dataset.userAvatar || '';
    var lastActive = new Date().toISOString();

    ['mousemove', 'keydown', 'click', 'scroll'].forEach(function (evt) {
      document.addEventListener(evt, function () { lastActive = new Date().toISOString(); }, { passive: true });
    });

    function userColor(userId) {
      var palette = ['#6366f1', '#ec4899', '#10b981', '#f59e0b', '#8b5cf6', '#06b6d4', '#f97316'];
      var h = 0;
      for (var i = 0; i < userId.length; i++) h = (h * 31 + userId.charCodeAt(i)) & 0xffffff;
      return palette[Math.abs(h) % palette.length];
    }

    function initials(name) {
      return name.trim().split(/\s+/).map(function (w) { return w[0] || ''; }).join('').slice(0, 2).toUpperCase();
    }

    function renderAvatars(editors) {
      var container = document.getElementById('presence-avatars');
      if (!container) return;
      var now = Date.now();
      var IDLE_MS = 5 * 60 * 1000;
      container.replaceChildren();
      editors.forEach(function (e) {
        var userId = String(e.user_id || '');
        var userName = String(e.user_name || '');
        var avatar = String(e.user_avatar || '');
        var idle = (now - new Date(e.last_active).getTime()) > IDLE_MS;
        var color = userColor(userId);
        var ring = idle ? '2px solid #9ca3af' : '2px solid ' + color;
        var opacity = idle ? '0.4' : '1';
        var label = userName + (idle ? ' (idle)' : '') + (userId === currentUserId ? ' (you)' : '');
        var node;
        if (avatar) {
          node = document.createElement('img');
          node.alt = userName;
          node.style.objectFit = 'cover';
          node = window.WorkerCmsImages.display(node, avatar, 'cover');
        } else {
          node = document.createElement('div');
          node.textContent = initials(userName);
          node.setAttribute('aria-label', label);
          node.style.background = color;
          node.style.display = 'flex';
          node.style.alignItems = 'center';
          node.style.justifyContent = 'center';
          node.style.fontSize = '11px';
          node.style.fontWeight = '700';
          node.style.color = '#fff';
        }
        node.title = label;
        node.style.width = '32px';
        node.style.height = '32px';
        node.style.borderRadius = '50%';
        node.style.outline = ring;
        node.style.opacity = opacity;
        node.style.transition = 'opacity .3s';
        container.appendChild(node);
      });
      if (editors.length > 1) {
        window.__cmsSync && window.__cmsSync.enable();
      } else {
        window.__cmsSync && window.__cmsSync.disable();
      }
    }

    function sendHeartbeat() {
      fetch('/admin/api/presence/' + pageId, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CMS-Background': '1' },
        body: JSON.stringify({ lastActive: lastActive, userAvatar: userAvatar }),
      }).catch(function () {});
    }

    function refreshPresence() {
      fetch('/admin/api/presence/' + pageId, { headers: { 'X-CMS-Background': '1' } })
        .then(function (r) { return r.json(); })
        .then(renderAvatars)
        .catch(function () {});
    }

    sendHeartbeat();
    refreshPresence();
    window.setInterval(sendHeartbeat, 30000);
    window.setInterval(refreshPresence, 8000);

    window.addEventListener('beforeunload', function () {
      fetch('/admin/api/presence/' + pageId, { method: 'DELETE', keepalive: true }).catch(function () {});
    });
  }

  function bindSync(bar) {
    var pageId = bar.dataset.pageId;
    var currentUserId = bar.dataset.userId;
    var userAvatar = bar.dataset.userAvatar || '';
    var indicator = document.getElementById('sync-indicator');
    var hlcCounter = 0;
    var register = new Map();
    var baseline = Object.create(null);
    var textDocs = Object.create(null);
    var ws = null;
    var reconnectTimer = null;
    var liveSyncEnabled = false;
    var editorsByPath = new Map();
    var badgeEls = new Map();
    var highlightOverlay = document.createElement('div');
    highlightOverlay.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:60';
    document.body.appendChild(highlightOverlay);

    function nextHlc() {
      return Date.now() + '.' + (++hlcCounter).toString().padStart(6, '0') + '.' + currentUserId;
    }

    function findField(path) {
      var escaped = path.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      return document.querySelector('[data-cms-sync-path="' + escaped + '"]')
        || document.querySelector('[name="' + escaped + '"]');
    }

    // Explicit aliases let bespoke plugin inputs keep their own POST field names.
    function fieldPath(el) {
      return el.getAttribute('data-cms-sync-path') || el.name || '';
    }

    function fieldValue(el) {
      return el.hasAttribute('data-cms-sync-path') && el.type === 'checkbox' ? (el.checked ? '1' : '') : el.value;
    }

    function setFieldValue(el, value) {
      if (el.hasAttribute('data-cms-sync-path') && el.type === 'checkbox') el.checked = value === '1';
      else el.value = value;
    }

    function sendRaw(path, value, hlc) {
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      ws.send(JSON.stringify({
        type: 'op', path: path, value: value, hlc: hlc, opId: crypto.randomUUID(),
      }));
    }

    function bytesToBase64(bytes) {
      var binary = '';
      for (var i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
      return btoa(binary);
    }

    function base64ToBytes(value) {
      var binary = atob(String(value || ''));
      var bytes = new Uint8Array(binary.length);
      for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return bytes;
    }

    // Apply only the changed span. Y.Text turns these positional changes into
    // commutative operations, so concurrent edits to one richtext field merge.
    function replaceText(ytext, value, origin) {
      var before = ytext.toString();
      if (before === value) return;
      var prefix = 0;
      while (prefix < before.length && prefix < value.length && before[prefix] === value[prefix]) prefix++;
      var oldEnd = before.length;
      var newEnd = value.length;
      while (oldEnd > prefix && newEnd > prefix && before[oldEnd - 1] === value[newEnd - 1]) {
        oldEnd--;
        newEnd--;
      }
      ytext.doc.transact(function () {
        if (oldEnd > prefix) ytext.delete(prefix, oldEnd - prefix);
        if (newEnd > prefix) ytext.insert(prefix, value.slice(prefix, newEnd));
      }, origin);
    }

    function resetTextDocument(state) {
      var Y = window.WorkerCmsY;
      var richtext = window.WorkerCmsRichtextMd;
      if (state.doc) state.doc.destroy();
      var doc = new Y.Doc();
      var ytext = doc.getText('markdown');
      state.doc = doc;
      state.text = ytext;
      ytext.observe(function (_event, transaction) {
        if (transaction.origin !== 'local') richtext.applyCollaborativeMarkdown(state.root, ytext.toString());
      });
      doc.on('update', function (update, origin) {
        if (origin !== 'local' || !state.synced) return;
        if (!ws || ws.readyState !== WebSocket.OPEN) {
          state.dirty = true;
          return;
        }
        ws.send(JSON.stringify({ type: 'text-update', path: state.path, update: bytesToBase64(update) }));
      });
    }

    function bindRichtextCrdt() {
      var Y = window.WorkerCmsY;
      var richtext = window.WorkerCmsRichtextMd;
      if (!Y || !richtext) return;
      document.querySelectorAll('[data-richtext-md]').forEach(function (root) {
        var source = root.querySelector('[data-richtext-source][name]');
        var markdown = root.querySelector('[data-richtext-markdown]');
        if (!source || !markdown || textDocs[source.name]) return;
        var state = {
          doc: null,
          text: null,
          path: source.name,
          root: root,
          baseline: markdown.value,
          pending: markdown.value,
          synced: false,
          dirty: false,
        };
        textDocs[source.name] = state;
        resetTextDocument(state);
        root.addEventListener('cms:richtext-change', function (event) {
          var value = event.detail && typeof event.detail.markdown === 'string'
            ? event.detail.markdown
            : markdown.value;
          state.pending = value;
          if (state.synced) replaceText(state.text, value, 'local');
        });
      });
    }

    bindRichtextCrdt();

    function setSyncStatus(status) {
      if (!indicator) return;
      if (status === 'idle') {
        indicator.hidden = true;
        indicator.title = '';
      } else if (status === 'connected') {
        indicator.hidden = false;
        indicator.style.background = '#10b981';
        indicator.title = 'Live sync active';
      } else if (status === 'connecting') {
        indicator.hidden = false;
        indicator.style.background = '#f59e0b';
        indicator.title = 'Connecting...';
      } else {
        indicator.hidden = false;
        indicator.style.background = '#9ca3af';
        indicator.title = 'Sync disconnected - changes still save normally';
      }
    }

    function applyRemote(op) {
      if (!op || op.userId === currentUserId) return;
      var path = op.path;
      var value = op.value != null ? String(op.value) : '';
      var cur = register.get(path);
      if (cur && cur.hlc >= (op.hlc || '')) return;
      register.set(path, { value: value, hlc: op.hlc });
      var el = findField(path);
      if (el) setFieldValue(el, value);
    }

    function sendOp(el) {
      var hlc = nextHlc();
      var path = fieldPath(el), value = fieldValue(el);
      register.set(path, { value: value, hlc: hlc });
      sendRaw(path, value, hlc);
    }

    document.querySelectorAll('input[name], textarea[name], select[name]').forEach(function (el) {
      var name = fieldPath(el);
      if (!/^[.@*#\d]/.test(name)) return;
      if (el.hasAttribute('data-richtext-source')) return;
      baseline[name] = fieldValue(el);
      el.addEventListener('input', function () { sendOp(el); });
      el.addEventListener('change', function () { sendOp(el); });
      el.addEventListener('focus', function () { sendFocus(fieldPath(el)); });
      el.addEventListener('blur', function () { sendBlur(fieldPath(el)); });
    });

    function forceField(path, value) {
      var el = findField(path);
      if (el) setFieldValue(el, value);
    }

    function userColor(userId) {
      var palette = ['#6366f1', '#ec4899', '#10b981', '#f59e0b', '#8b5cf6', '#06b6d4', '#f97316'];
      var h = 0;
      for (var i = 0; i < userId.length; i++) h = (h * 31 + userId.charCodeAt(i)) & 0xffffff;
      return palette[Math.abs(h) % palette.length];
    }

    function initials(name) {
      return (name || '?').trim().split(/\s+/).map(function (w) { return w[0] || ''; }).join('').slice(0, 2).toUpperCase();
    }

    function positionBadge(path) {
      var badge = badgeEls.get(path);
      var el = findField(path);
      if (!badge || !el) return;
      var r = el.getBoundingClientRect();
      if (!r.width && !r.height) { badge.style.display = 'none'; return; }
      badge.style.display = 'flex';
      badge.style.left = r.right + 'px';
      badge.style.top = r.top + 'px';
    }

    function renderHighlight(path) {
      var el = findField(path);
      var users = editorsByPath.get(path) ? Array.from(editorsByPath.get(path).keys()) : [];
      if (!el || !users.length) {
        if (badgeEls.get(path)) { badgeEls.get(path).remove(); badgeEls.delete(path); }
        if (el) el.style.outline = '';
        return;
      }
      var color = editorsByPath.get(path).get(users[0]).color;
      el.style.outline = '2px solid ' + color;
      el.style.outlineOffset = '1px';
      var badge = badgeEls.get(path);
      if (!badge) {
        badge = document.createElement('div');
        badge.style.cssText = 'position:absolute;display:flex;gap:2px;transform:translate(-50%,-50%)';
        highlightOverlay.appendChild(badge);
        badgeEls.set(path, badge);
      }
      badge.replaceChildren();
      users.forEach(function (uid) {
        var info = editorsByPath.get(path).get(uid);
        var node;
        if (info.avatar) {
          node = document.createElement('img');
          node.alt = '';
          node.style.objectFit = 'cover';
          node = window.WorkerCmsImages.display(node, info.avatar, 'cover');
        } else {
          node = document.createElement('div');
          node.textContent = initials(info.name);
          node.style.background = info.color;
          node.style.color = '#fff';
          node.style.fontSize = '9px';
          node.style.fontWeight = '700';
          node.style.display = 'flex';
          node.style.alignItems = 'center';
          node.style.justifyContent = 'center';
        }
        node.title = info.name + ' is editing';
        node.style.width = '18px';
        node.style.height = '18px';
        node.style.borderRadius = '50%';
        node.style.border = '2px solid #fff';
        node.style.boxShadow = '0 0 0 1px ' + info.color;
        badge.appendChild(node);
      });
      positionBadge(path);
    }

    function setFieldEditor(path, userId, info) {
      if (!editorsByPath.has(path)) editorsByPath.set(path, new Map());
      editorsByPath.get(path).set(userId, info);
      renderHighlight(path);
    }

    function removeFieldEditor(path, userId) {
      var entry = editorsByPath.get(path);
      if (entry) {
        entry.delete(userId);
        if (!entry.size) editorsByPath.delete(path);
      }
      renderHighlight(path);
    }

    function removeUserHighlights(userId) {
      Array.from(editorsByPath.keys()).forEach(function (path) {
        if (editorsByPath.get(path).has(userId)) removeFieldEditor(path, userId);
      });
    }

    function clearAllHighlights() {
      Array.from(badgeEls.keys()).forEach(function (path) {
        badgeEls.get(path).remove();
        var el = findField(path);
        if (el) el.style.outline = '';
      });
      badgeEls = new Map();
      editorsByPath = new Map();
    }

    function repositionBadges() {
      Array.from(badgeEls.keys()).forEach(positionBadge);
    }
    window.addEventListener('scroll', repositionBadges, true);
    window.addEventListener('resize', repositionBadges);

    function sendFocus(path) {
      if (!liveSyncEnabled || !ws || ws.readyState !== WebSocket.OPEN) return;
      ws.send(JSON.stringify({ type: 'focus', path: path, userAvatar: userAvatar }));
    }

    function sendBlur(path) {
      if (!liveSyncEnabled || !ws || ws.readyState !== WebSocket.OPEN) return;
      ws.send(JSON.stringify({ type: 'blur', path: path }));
    }

    function connect() {
      if (!liveSyncEnabled) return;
      if (ws && ws.readyState < 2) return;
      clearTimeout(reconnectTimer);
      setSyncStatus('connecting');
      var proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(proto + '//' + location.host + '/admin/api/sync/' + pageId);
      ws.onopen = function () {
        setSyncStatus('connected');
        ws.send(JSON.stringify({ type: 'sync' }));
        Object.keys(textDocs).forEach(function (path) {
          var state = textDocs[path];
          ws.send(JSON.stringify({ type: 'text-sync', path: path, baseline: state.baseline }));
        });
        var active = document.activeElement;
        if (active && /^[.@*#\d]/.test(fieldPath(active))) sendFocus(fieldPath(active));
      };
      ws.onmessage = function (e) {
        var msg;
        try { msg = JSON.parse(e.data); } catch (_error) { return; }
        if (msg.type === 'snapshot') {
          var serverMax = new Map();
          (msg.ops || []).forEach(function (op) {
            if (!serverMax.get(op.path) || op.hlc > serverMax.get(op.path)) serverMax.set(op.path, op.hlc);
            applyRemote(op);
          });
          Array.from(register.keys()).forEach(function (path) {
            var r = register.get(path);
            if (!serverMax.get(path) || r.hlc > serverMax.get(path)) sendRaw(path, r.value, r.hlc);
          });
        } else if (msg.type === 'op') {
          applyRemote(msg);
          if (!editorsByPath.get(msg.path) || !editorsByPath.get(msg.path).has(msg.userId)) {
            setFieldEditor(msg.path, msg.userId, { name: msg.userName, color: userColor(msg.userId), avatar: '' });
          }
        } else if (msg.type === 'text-sync') {
          var textState = textDocs[msg.path];
          if (!textState || !msg.update) return;
          var wasSynced = textState.synced;
          var pendingText = textState.pending;
          window.WorkerCmsY.applyUpdate(textState.doc, base64ToBytes(msg.update), 'remote');
          textState.synced = true;
          if (!wasSynced && pendingText !== textState.baseline) {
            replaceText(textState.text, pendingText, 'local');
          } else {
            window.WorkerCmsRichtextMd.applyCollaborativeMarkdown(textState.root, textState.text.toString());
          }
          textState.pending = textState.text.toString();
          if (textState.dirty) {
            var fullUpdate = window.WorkerCmsY.encodeStateAsUpdate(textState.doc);
            ws.send(JSON.stringify({ type: 'text-update', path: msg.path, update: bytesToBase64(fullUpdate) }));
            textState.dirty = false;
          }
        } else if (msg.type === 'text-update') {
          var remoteTextState = textDocs[msg.path];
          if (!remoteTextState || !msg.update) return;
          window.WorkerCmsY.applyUpdate(remoteTextState.doc, base64ToBytes(msg.update), 'remote');
        } else if (msg.type === 'focus') {
          setFieldEditor(msg.path, msg.userId, {
            name: msg.userName, color: userColor(msg.userId), avatar: msg.userAvatar || '',
          });
        } else if (msg.type === 'blur') {
          if (msg.clearAll) removeUserHighlights(msg.userId);
          else removeFieldEditor(msg.path, msg.userId);
        } else if (msg.type === 'reset') {
          (msg.entries || []).forEach(function (entry) {
            if (entry.baseline) {
              register.delete(entry.path);
              forceField(entry.path, baseline[entry.path] != null ? baseline[entry.path] : '');
            } else {
              register.set(entry.path, { value: entry.value, hlc: entry.hlc });
              forceField(entry.path, entry.value);
            }
          });
        } else if (msg.type === 'saved') {
          Object.keys(baseline).forEach(function (path) {
            var el = findField(path);
            if (el) baseline[path] = fieldValue(el);
          });
          register = new Map();
          Object.keys(textDocs).forEach(function (path) {
            var state = textDocs[path];
            state.baseline = state.text.toString();
            state.pending = state.baseline;
            state.synced = false;
            state.dirty = false;
            resetTextDocument(state);
            if (ws && ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'text-sync', path: path, baseline: state.baseline }));
            }
          });
        }
      };
      ws.onclose = ws.onerror = function () {
        clearAllHighlights();
        if (!liveSyncEnabled) {
          setSyncStatus('idle');
          return;
        }
        setSyncStatus('disconnected');
        reconnectTimer = setTimeout(connect, 4000);
      };
    }

    function disconnect() {
      liveSyncEnabled = false;
      clearTimeout(reconnectTimer);
      if (ws) {
        ws.onclose = ws.onerror = null;
        try { ws.close(1000, 'No co-editors'); } catch (_error) {}
        ws = null;
      }
      clearAllHighlights();
      setSyncStatus('idle');
    }

    window.__cmsSync = {
      enable: function () {
        if (liveSyncEnabled) return;
        liveSyncEnabled = true;
        connect();
      },
      disable: disconnect,
    };

    window.addEventListener('beforeunload', function () {
      if (ws) try { ws.close(1001, 'Leaving'); } catch (_error) {}
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
}());
