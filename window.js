/* ═══════════════════════════ State ═══════════════════════════ */
var requestLog      = [];
var groups          = {};
var groupOrder      = [];
var isPaused        = false;
var selectedRequest = null;
var visibleList     = [];   // current filtered list, kept in sync for arrow navigation
var knownFolders    = [];   // array of {id,name,preview,...}
var defaultFolderId = "";   // "" = No Selection
var showFilledOnly  = false;
var touchedGroups   = new Set();
var showTouchedOnly = false;

function $(id) { return document.getElementById(id); }

/* ═══════════════════════════ Boot ════════════════════════════ */

function hideLoading() {
  var el = $("loadingOverlay");
  if (el) el.style.display = "none";
}

function initApp() {
  var keys = ["mediatracker_exclude", "mediatracker_folders", "mediatracker_filter", "lms_host", "lms_port", "lms_https", "lms_token"];
  browser.storage.local.get(keys, function (d) {
    var rawExclude = d["mediatracker_exclude"] || "";
    excludePatterns = rawExclude.split(";").map(function (s) { return s.trim().toLowerCase(); }).filter(Boolean);

    try { knownFolders = JSON.parse(d["mediatracker_folders"] || "[]"); } catch(e) { knownFolders = []; }

    var savedFilter = d["mediatracker_filter"] || "all";
    if ($("filterSelect").querySelector('option[value="' + savedFilter + '"]')) {
      $("filterSelect").value = savedFilter;
    }

    sendExcludesToBackground();
    browser.runtime.sendMessage({ action: "set-filter", filter: $("filterSelect").value }).catch(function () {});

    renderFolderDropdown();
    loadGroups();
    refreshLog();
    setInterval(refreshLog, 2000);

    hideLoading();

    browser.runtime.connect({ name: "tracker-window" });
  });
}

/* ═══════════════════════════ Known Folders ═══════════════════ */

function saveKnownFolders() {
  browser.storage.local.set({ "mediatracker_folders": JSON.stringify(knownFolders) });
}

function folderById(id) {
  for (var i = 0; i < knownFolders.length; i++) {
    if (knownFolders[i].id === id) return knownFolders[i];
  }
  return null;
}

function renderFolderDropdown() {
  var sel = $("defaultFolderSelect");
  var prev = sel.value;
  sel.innerHTML = '<option value="">No Selection</option>';
  knownFolders.forEach(function (f) {
    var o = document.createElement("option");
    o.value = f.id;
    o.textContent = f.name.length > 50 ? f.name.slice(0, 50) + "…" : f.name;
    sel.appendChild(o);
  });
  // Restore previous selection if still valid
  if (prev && folderById(prev)) sel.value = prev;
  else { sel.value = ""; defaultFolderId = ""; }
}

$("defaultFolderSelect").addEventListener("change", function () {
  defaultFolderId = this.value;
  if (this.value) {
    requestAnimationFrame(function () {
      var hdr = document.getElementById(this.value);
      if (hdr) hdr.scrollIntoView({ block: "start" });
    }.bind(this));
  }
});

$("scrollToFolderBtn").addEventListener("click", function () {
  if (!defaultFolderId) return;
  var hdr = document.getElementById(defaultFolderId);
  if (hdr) hdr.scrollIntoView({ block: "start" });
});

/* ═══════════════════════════ Arrow key navigation ═══════════ */
document.addEventListener("keydown", function (e) {
  if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
  // Don't hijack input/textarea focus
  var tag = document.activeElement && document.activeElement.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
  if (!visibleList.length) return;

  e.preventDefault();

  var cur = visibleList.indexOf(selectedRequest);
  var next;
  if (e.key === "ArrowDown") {
    next = (cur < 0) ? 0 : Math.min(cur + 1, visibleList.length - 1);
  } else {
    next = (cur < 0) ? visibleList.length - 1 : Math.max(cur - 1, 0);
  }

  if (next === cur) return;
  selectedRequest = visibleList[next];
  renderRequestList();
  renderGroups();
  renderDetail();

  // Scroll selected row into view
  var el = $("requestList").querySelector("[data-vi='" + next + "']");
  if (el) el.scrollIntoView({ block: "nearest" });
});

/* ═══════════════════════════ Messaging ════════════════════════ */
function refreshLog() {
  browser.runtime.sendMessage({ action: "getLog" }, function (res) {
    if (res && res.log) requestLog = res.log;
    renderRequestList();
    updateSummary();
  });
}

$("filledOnlyBtn").addEventListener("click", function () {
  showFilledOnly = !showFilledOnly;
  this.classList.toggle("active", showFilledOnly);
  renderGroups();
});

$("touchedOnlyBtn").addEventListener("click", function () {
  showTouchedOnly = !showTouchedOnly;
  this.classList.toggle("active", showTouchedOnly);
  renderGroups();
});

function loadGroups() {
  browser.runtime.sendMessage({ action: "groups-get" }, function (res) {
    if (res) { groups = res.groups; groupOrder = res.groupOrder || []; }
    renderGroups();
    renderRequestList();   // re-filter left panel against updated assigned set
    updateSummary();
  });
}

/* ═══════════════════════════ Assigned URL index ══════════════ */
function buildAssignedUrls() {
  var set = {};
  for (var i = 0; i < groupOrder.length; i++) {
    var reqs = (groups[groupOrder[i]] || {}).requests || [];
    for (var j = 0; j < reqs.length; j++) {
      if (reqs[j].url) set[reqs[j].url] = true;
    }
  }
  return set;
}

/* ═══════════════════════════ Left panel ══════════════════════ */
function renderRequestList() {
  var search   = $("searchInput").value.toLowerCase();
  var assigned = buildAssignedUrls();

  var list = requestLog.filter(function (r) {
    return !assigned[r.url];
  });

  if (search) {
    list = list.filter(function (r) {
      return ((r.url || "").toLowerCase().includes(search)) ||
             ((r.originUrl || "").toLowerCase().includes(search)) ||
             ((r.host || "").toLowerCase().includes(search));
    });
  }

  var container = $("requestList");
  container.innerHTML = "";

  // Build origin→color-index map in newest-first display order
  var originColorMap = {};
  var nextColorIdx = 0;
  var displayList = [];
  var start = Math.max(0, list.length - 500);
  for (var i = list.length - 1; i >= start; i--) {
    displayList.push(list[i]);
  }
  displayList.forEach(function (r) {
    var origin = resolveOrigin(r);
    if (origin && !(origin in originColorMap)) {
      originColorMap[origin] = nextColorIdx % 10;
      nextColorIdx++;
    }
  });

  // Store for arrow-key navigation (newest first order matches DOM order)
  visibleList = displayList;

  for (var vi = 0; vi < visibleList.length; vi++) {
    var r = visibleList[vi];
    var colorIdx = -1;
    var origin = resolveOrigin(r);
    if (origin && origin in originColorMap) colorIdx = originColorMap[origin];
    container.appendChild(buildRequestRow(r, vi, colorIdx));
  }
}

function buildRequestRow(r, vi, colorIdx) {
  var row = document.createElement("div");
  row.className = "request-row" + (selectedRequest === r ? " selected" : "");
  if (colorIdx >= 0) row.classList.add("src-" + colorIdx);
  row.dataset.vi = vi;

  var badge = document.createElement("span");
  badge.className = "req-badge " + (r.category || "OTHER");
  badge.textContent = r.mediaType || r.category || "-";
  row.appendChild(badge);

  var col = document.createElement("div");
  col.className = "request-col";

  // Line 1: URL + status
  var mainLine = document.createElement("div");
  mainLine.className = "request-row-main";

  var urlSpan = document.createElement("span");
  urlSpan.className = "request-url";
  if (r.category === "STREAM")        urlSpan.classList.add("stream");
  else if (r.category === "SUBTITLE") urlSpan.classList.add("sub");
  else if (r.mediaType)               urlSpan.classList.add("media");
  urlSpan.textContent = smartUrl(r.url);
  urlSpan.title = r.url || "";
  mainLine.appendChild(urlSpan);

  var statusEl = document.createElement("span");
  var st = r.statusCode;
  statusEl.className = "req-status" + (st === -1 ? " err" : (st >= 200 && st < 400 ? " ok" : ""));
  statusEl.textContent = (st == null) ? "" : (st === -1 ? "ERR" : String(st));
  mainLine.appendChild(statusEl);

  if (r.hitCount && r.hitCount > 1) {
    var hitEl = document.createElement("span");
    hitEl.className = "req-hit-count";
    hitEl.textContent = "×" + r.hitCount;
    hitEl.title = "Seen " + r.hitCount + " times";
    mainLine.appendChild(hitEl);
  }

  col.appendChild(mainLine);

  // Line 2: origin — prefer originUrl, fall back to documentUrl, strip to host only
  var rawOrigin = (r.originUrl && r.originUrl !== "-") ? r.originUrl
                : (r.documentUrl && r.documentUrl !== "-") ? r.documentUrl
                : "";
  if (rawOrigin && rawOrigin !== r.url) {
    var displayOrigin = rawOrigin;
    try {
      var p = new URL(rawOrigin);
      displayOrigin = p.origin;   // scheme + host, no path
    } catch(e) {}
    var originSpan = document.createElement("div");
    originSpan.className = "request-origin";
    originSpan.textContent = "↳ " + displayOrigin;
    originSpan.title = rawOrigin;
    col.appendChild(originSpan);
  }

  row.appendChild(col);

  row.addEventListener("click", function () {
    selectedRequest = (selectedRequest === r) ? null : r;
    renderRequestList();
    renderGroups();
    renderDetail();
  });

  return row;
}

/* ═══════════════════════════ Right panel ═════════════════════ */
function renderGroups() {
  var area = $("groupsArea");
  var ph   = $("groupsPlaceholder");

  var cards = area.querySelectorAll(".group-card, .folder-section-header");
  for (var i = 0; i < cards.length; i++) cards[i].remove();

  if (!groupOrder.length) {
    ph.style.display = "";
    return;
  }
  ph.style.display = "none";

  // Build ordered list of folder buckets, preserving groupOrder sequence within each.
  // Bucket key "" = no folder (rendered last without a section header).
  var bucketKeys  = [];   // ordered unique folderId values (in first-seen order)
  var buckets     = {};   // folderId -> [groupName, ...]

  for (var gi = 0; gi < groupOrder.length; gi++) {
    var name = groupOrder[gi];
    if (showFilledOnly && !((groups[name] || {}).requests || []).length) continue;
    if (showTouchedOnly && !touchedGroups.has(name)) continue;
    var fid  = (groups[name] || {}).folderId || "";
    if (!buckets[fid]) { buckets[fid] = []; bucketKeys.push(fid); }
    buckets[fid].push(name);
  }

  // Render folder buckets — titled ones sorted alphabetically, unfiled last
  var orderedKeys = bucketKeys.filter(function (k) { return k !== ""; });
  orderedKeys.sort(function (a, b) {
    var fa = folderById(a), fb = folderById(b);
    var na = fa ? fa.name : a, nb = fb ? fb.name : b;
    return na.localeCompare(nb);
  });
  if (buckets[""]) orderedKeys.push("");

  var isFirst = true;
  orderedKeys.forEach(function (fid) {
    var hdr = document.createElement("div");
    hdr.id = fid;
    hdr.className = "folder-section-header" + (isFirst ? " first" : "");

    if (fid === "") {
      hdr.classList.add("no-folder");
      var nameSpan = document.createElement("span");
      nameSpan.className = "fsh-name";
      nameSpan.textContent = "No Folder";
      hdr.appendChild(nameSpan);
    } else {
      var folder = folderById(fid);
      if (!folder) hdr.classList.add("orphaned");
      if (folder && folder.preview) {
        var img = document.createElement("img");
        img.src = "data:image/jpeg;base64," + folder.preview;
        img.alt = folder.name;
        hdr.appendChild(img);
      }
      var nameSpan = document.createElement("span");
      nameSpan.className = "fsh-name";
      nameSpan.textContent = folder ? folder.name : "Unknown folder";
      var idSpan = document.createElement("span");
      idSpan.className = "fsh-id";
      idSpan.textContent = fid;
      hdr.appendChild(nameSpan);
      hdr.appendChild(idSpan);
    }

    area.appendChild(hdr);
    buckets[fid].forEach(function (n) {
      area.appendChild(buildGroupCard(n, groups[n] || {}));
    });
    isFirst = false;
  });
}

function buildGroupCard(name, grp) {
  var card = document.createElement("div");
  card.className = "group-card" + (selectedRequest ? " ready-to-receive" : "");
  card.dataset.name = name;

  /* header */
  var hdr = document.createElement("div");
  hdr.className = "group-card-header";

  var nameEl = document.createElement("span");
  nameEl.className = "group-card-name";
  var typeLabel = { m3u8_vtt: "M3U8 & VTT", m3u8: "M3U8", m3u8_audio: "M3U8 as Audio", file: "File", mp4: "MP4", mp3: "MP3", vtt: "VTT" };
  nameEl.textContent = (grp.displayName || name) + " – " + (typeLabel[grp.type] || "M3U8 & VTT");
  nameEl.title = grp.displayName || name;

  var countEl = document.createElement("span");
  countEl.className = "group-card-count";
  var cnt = (grp.requests || []).length;
  countEl.textContent = cnt ? cnt + " items" : "";

  var cleanBtn = document.createElement("button");
  cleanBtn.className = "group-card-clean";
  cleanBtn.textContent = "⌫";
  cleanBtn.title = "Clear items (keep group)";
  (function (n, grp) {
    cleanBtn.addEventListener("click", function () {
      var cnt = (grp.requests || []).length;
      if (!cnt) return;
      if (!confirm("Clear " + cnt + " item" + (cnt === 1 ? "" : "s") + " from \"" + (grp.displayName || n) + "\"? The group will remain.")) return;
      browser.runtime.sendMessage({ action: "group-clear-items", name: n }, function () {
        touchedGroups.add(n);
        loadGroups();
      });
    });
  })(name, grp);

  // AUTO button — only for m3u8_vtt groups
  var autoBtn = null;
  if ((grp.type || "m3u8_vtt") === "m3u8_vtt") {
    autoBtn = document.createElement("button");
    autoBtn.className = "group-card-auto";
    autoBtn.textContent = "Auto";
    autoBtn.title = "Auto-assign first unassigned STREAM and SUBTITLE from the visible list";
    (function (n) {
      autoBtn.addEventListener("click", function () {
        // Clear existing items first so we always start fresh
        browser.runtime.sendMessage({ action: "group-clear-items", name: n }, function () {
          // Build assigned set excluding this group (its items were just cleared)
          var assigned = {};
          for (var gi = 0; gi < groupOrder.length; gi++) {
            if (groupOrder[gi] === n) continue;
            var reqs = (groups[groupOrder[gi]] || {}).requests || [];
            for (var ri = 0; ri < reqs.length; ri++) {
              if (reqs[ri].url) assigned[reqs[ri].url] = true;
            }
          }
          var unassigned = requestLog.filter(function (r) { return !assigned[r.url]; });

          var stream   = null;
          var subtitle = null;
          for (var i = unassigned.length - 1; i >= 0; i--) {
            var r = unassigned[i];
            if (!stream   && (r.category === "STREAM"   || r.mediaType === "STREAM"))   stream   = r;
            if (!subtitle && (r.category === "SUBTITLE" || r.mediaType === "SUBTITLE")) subtitle = r;
            if (stream && subtitle) break;
          }

          if (!stream && !subtitle) { loadGroups(); return; }

          var toAssign = [stream, subtitle].filter(Boolean);
          var done = 0;
          toAssign.forEach(function (r) {
            browser.runtime.sendMessage({
              action: "group-add-item",
              groupName: n,
              request: {
                url:          r.url,
                method:       r.method        || "GET",
                typeLabel:    r.typeLabel     || r.type || "",
                category:     r.category      || "OTHER",
                mediaType:    r.mediaType     || null,
                timestamp:    r.timestamp     || Date.now(),
                statusCode:   r.statusCode,
                originUrl:    r.originUrl     || "",
                documentUrl:  r.documentUrl   || "",
                referer:      r.referer       || "",
                originHeader: r.originHeader  || "",
              }
            }, function () {
              done++;
              if (done === toAssign.length) {
                touchedGroups.add(n);
                loadGroups();
              }
            });
          });
        }); // end group-clear-items callback
      });
    })(name);
  }

  var closeBtn = document.createElement("button");
  closeBtn.className = "group-card-close";
  closeBtn.textContent = "×";
  closeBtn.title = "Delete group";
  closeBtn.addEventListener("click", function () {
    browser.runtime.sendMessage({ action: "group-delete", name: name }, function () {
      touchedGroups.delete(name);
      loadGroups();
    });
  });

  var sortBtn = document.createElement("button");
  sortBtn.className = "group-card-sort";
  sortBtn.textContent = "⇅";
  sortBtn.title = "Sort groups by name";
  sortBtn.addEventListener("click", function () {
    browser.runtime.sendMessage({ action: "sort-groups" }, function () {
      loadGroups();
    });
  });

  hdr.appendChild(nameEl);
  hdr.appendChild(countEl);
  if (autoBtn) hdr.appendChild(autoBtn);
  // Send button — only when group has items
  if (cnt > 0) {
    var sendBtn = document.createElement("button");
    sendBtn.className = "group-card-send";
    sendBtn.textContent = "↑";
    sendBtn.title = "Send to Limited Media Server queue";
    (function (n, g) {
      sendBtn.addEventListener("click", function () {
        openQueueWindow([buildGroupPayload(n, g)]);
      });
    })(name, grp);
    hdr.appendChild(sendBtn);
  }
  hdr.appendChild(sortBtn);
  hdr.appendChild(cleanBtn);
  hdr.appendChild(closeBtn);
  card.appendChild(hdr);

  /* body — type buttons */
  var body = document.createElement("div");
  body.className = "group-card-body";

  var type = grp.type || "m3u8_vtt";
  var requests = grp.requests || [];

  if (type === "m3u8_vtt") {
    var m3u8Btn = makeTypeButton("M3U8", requests, function (r) {
      return r.category === "STREAM" || (r.mediaType === "STREAM") ||
             /\.m3u8|\.mpd|master/i.test(r.url || "");
    });
    var vttBtn = makeTypeButton("VTT", requests, function (r) {
      return r.category === "SUBTITLE" || r.mediaType === "SUBTITLE" ||
             /\.vtt/i.test(r.url || "");
    });
    m3u8Btn.addEventListener("click", function () { assignSelected(name); });
    vttBtn.addEventListener("click",  function () { assignSelected(name); });
    body.appendChild(m3u8Btn);
    body.appendChild(vttBtn);
  } else if (type === "m3u8") {
    var m3u8VBtn = makeTypeButton("M3U8", requests, function (r) {
      return r.category === "STREAM" || r.mediaType === "STREAM" ||
             /\.m3u8|\.mpd|master/i.test(r.url || "");
    });
    m3u8VBtn.addEventListener("click", function () { assignSelected(name); });
    body.appendChild(m3u8VBtn);
  } else if (type === "m3u8_audio") {
    var m3u8ABtn = makeTypeButton("M3U8", requests, function (r) {
      return r.category === "STREAM" || r.mediaType === "STREAM" ||
             /\.m3u8|\.mpd|master/i.test(r.url || "");
    });
    m3u8ABtn.addEventListener("click", function () { assignSelected(name); });
    body.appendChild(m3u8ABtn);
  } else if (type === "mp4") {
    var mp4Btn = makeTypeButton("MP4", requests, function (r) {
      return /\.mp4/i.test(r.url || "");
    });
    mp4Btn.addEventListener("click", function () { assignSelected(name); });
    body.appendChild(mp4Btn);
  } else if (type === "mp3") {
    var mp3Btn = makeTypeButton("MP3", requests, function (r) {
      return /\.mp3/i.test(r.url || "");
    });
    mp3Btn.addEventListener("click", function () { assignSelected(name); });
    body.appendChild(mp3Btn);
  } else if (type === "vtt") {
    var vttOnlyBtn = makeTypeButton("VTT", requests, function (r) {
      return r.category === "SUBTITLE" || r.mediaType === "SUBTITLE" ||
             /\.vtt/i.test(r.url || "");
    });
    vttOnlyBtn.addEventListener("click", function () { assignSelected(name); });
    body.appendChild(vttOnlyBtn);
  } else {
    var fileBtn = makeTypeButtonAll("FILE", requests);
    fileBtn.addEventListener("click", function () { assignSelected(name); });
    body.appendChild(fileBtn);
  }

  card.appendChild(body);
  return card;
}

function makeTypeButton(label, requests, filterFn) {
  var matches = requests.filter(filterFn);
  var hasItems = matches.length > 0;
  var btn = document.createElement("button");
  btn.className = "type-btn" + (hasItems ? " active" : "");
  btn.textContent = (hasItems ? "✅ " : "") + label + (hasItems ? " (" + matches.length + ")" : "");
  btn.title = matches.map(function (r) { return r.url; }).join("\n") || "Click to assign selected request";
  return btn;
}

function makeTypeButtonAll(label, requests) {
  var hasItems = requests.length > 0;
  var btn = document.createElement("button");
  btn.className = "type-btn" + (hasItems ? " active" : "");
  btn.textContent = (hasItems ? "✅ " : "") + label + (hasItems ? " (" + requests.length + ")" : "");
  btn.title = requests.map(function (r) { return r.url; }).join("\n") || "Click to assign selected request";
  return btn;
}

/* ═══════════════════════════ Detail pane ════════════════════ */
function renderDetail() {
  var pane = $("detailPane");
  if (!selectedRequest) {
    pane.classList.remove("visible");
    return;
  }
  pane.classList.add("visible");

  var r = selectedRequest;
  $("detailTitle").textContent = truncate(r.url, 60);

  var rows = [
    ["URL",          r.url,                    "url"],
    ["Method",       r.method || "-",          ""],
    ["Status",       r.statusCode == null ? "pending" : (r.statusCode === -1 ? "ERROR" : String(r.statusCode)), ""],
    ["Type",         r.typeLabel || "-",       ""],
    ["Category",     r.category || "-",        ""],
    ["Host",         r.host || "-",            ""],
    ["Origin URL",   r.originUrl || "-",       "url"],
    ["Document URL", r.documentUrl || "-",     "url"],
    ["Referer hdr",  r.referer || "-",         "url"],
    ["Origin hdr",   r.originHeader || "-",    "url"],
    ["Frame",        r.frameId != null && r.frameId !== '-' ? (r.frameId === 0 ? "main (0)" : "sub-frame (" + r.frameId + ")") : "-", ""],
  ];

  var body = $("detailBody");
  body.innerHTML = "";
  rows.forEach(function (row) {
    var div = document.createElement("div");
    div.className = "detail-row";
    var lbl = document.createElement("span");
    lbl.className = "detail-label";
    lbl.textContent = row[0];
    var val = document.createElement("span");
    val.className = "detail-value" + (row[2] ? " " + row[2] : "");
    val.textContent = row[1] || "-";
    val.title = row[1] || "";
    div.appendChild(lbl);
    div.appendChild(val);
    body.appendChild(div);
  });
}

$("detailCloseBtn").addEventListener("click", function () {
  selectedRequest = null;
  renderRequestList();
  renderGroups();
  renderDetail();
});

$("removeRequestBtn").addEventListener("click", function () {
  if (!selectedRequest) return;
  var url = selectedRequest.url;
  browser.runtime.sendMessage({ action: "removeRequest", url: url }, function () {
    requestLog = requestLog.filter(function (r) { return r.url !== url; });
    selectedRequest = null;
    renderRequestList();
    renderDetail();
    updateSummary();
  });
});

/* ═══════════════════════════ Quick Exclude ══════════════════ */
(function () {
  var qeSelectedIndex = -1;
  var qeChars = [];

  function qeTail(url) {
    try {
      var path = new URL(url).pathname;
      var tail = path.split("/").filter(Boolean).pop() || new URL(url).hostname;
      return tail.length > 32 ? tail.slice(tail.length - 32) : tail;
    } catch (e) {
      var idx = url.lastIndexOf("/");
      var s = idx >= 0 ? url.slice(idx + 1) : url;
      return s.length > 32 ? s.slice(s.length - 32) : s;
    }
  }

  function openQuickExclude() {
    if (!selectedRequest) return;
    qeChars = qeTail(selectedRequest.url).split("");
    qeSelectedIndex = -1;

    var container = $("qeChars");
    container.innerHTML = "";
    qeChars.forEach(function (ch, i) {
      var span = document.createElement("span");
      span.className = "qe-char";
      span.textContent = ch;
      span.addEventListener("click", function () {
        qeSelectedIndex = i;
        renderQeSelection();
      });
      container.appendChild(span);
    });

    $("qePreview").textContent = "—";
    $("qeSaveBtn").disabled = true;
    $("quickExcludeBackdrop").classList.add("open");
  }

  function renderQeSelection() {
    var spans = $("qeChars").querySelectorAll(".qe-char");
    spans.forEach(function (s, i) {
      s.classList.toggle("selected", i >= qeSelectedIndex);
    });
    if (qeSelectedIndex >= 0) {
      $("qePreview").textContent = qeChars.slice(qeSelectedIndex).join("");
      $("qeSaveBtn").disabled = false;
    }
  }

  function closeQuickExclude() {
    $("quickExcludeBackdrop").classList.remove("open");
  }

  $("quickExcludeBtn").addEventListener("click", openQuickExclude);

  $("qeCancelBtn").addEventListener("click", closeQuickExclude);

  $("quickExcludeBackdrop").addEventListener("click", function (e) {
    if (e.target === this) closeQuickExclude();
  });

  $("qeSaveBtn").addEventListener("click", function () {
    if (qeSelectedIndex < 0) return;
    var pattern = qeChars.slice(qeSelectedIndex).join("");
    browser.storage.local.get(["mediatracker_exclude"], function (d) {
      var existing = (d["mediatracker_exclude"] || "").trim();
      var raw = existing ? existing + ";" + pattern : pattern;
      savePrefs(raw);
      closeQuickExclude();
    });
  });
})();


function assignSelected(groupName) {
  if (!selectedRequest) return;
  var r = selectedRequest;
  browser.runtime.sendMessage({
    action: "group-add-item",
    groupName: groupName,
    request: {
      url:          r.url,
      method:       r.method        || "GET",
      typeLabel:    r.typeLabel     || r.type || "",
      category:     r.category      || "OTHER",
      mediaType:    r.mediaType     || null,
      timestamp:    r.timestamp     || Date.now(),
      statusCode:   r.statusCode,
      originUrl:    r.originUrl     || "",
      documentUrl:  r.documentUrl   || "",
      referer:      r.referer       || "",
      originHeader: r.originHeader  || "",
    }
  }, function () {
    touchedGroups.add(groupName);
    selectedRequest = null;
    loadGroups();
  });
}

/* ═══════════════════════════ Preferences ════════════════════ */
var excludePatterns = [];  // array of lowercase strings

function savePrefs(raw) {
  browser.storage.local.set({ "mediatracker_exclude": raw });
  excludePatterns = raw.split(";").map(function (s) { return s.trim().toLowerCase(); }).filter(Boolean);
  sendExcludesToBackground();
}

function sendExcludesToBackground() {
  browser.runtime.sendMessage({ action: "set-excludes", patterns: excludePatterns }).catch(function () {});
}

function isExcluded(url) {
  if (!excludePatterns.length) return false;
  var u = (url || "").toLowerCase();
  for (var i = 0; i < excludePatterns.length; i++) {
    if (u.includes(excludePatterns[i])) return true;
  }
  return false;
}

$("prefsBtn").addEventListener("click", function () {
  var raw = excludePatterns.join(";");
  $("prefsExclude").value = raw;
  updatePrefsCount(raw);
  renderPrefsFolderList();
  $("prefsFolderPaste").value = "";
  $("prefsFolderError").style.display = "none";
  updateStorageUsage();
  browser.storage.local.get(["lms_host", "lms_port", "lms_https", "lms_token"], function (d) {
    $("lmsHost").value  = d["lms_host"]  || "";
    $("lmsPort").value  = d["lms_port"]  || "";
    $("lmsHttps").checked = !!d["lms_https"];
    $("lmsToken").value = d["lms_token"] || "";
    $("lmsTestResult").textContent = "";
  });
  setPrefsTab("folders");   // default tab on open
  $("prefsBackdrop").classList.add("open");
});

function setPrefsTab(name) {
  document.querySelectorAll(".pref-tab").forEach(function (btn) {
    btn.classList.toggle("active", btn.dataset.preftab === name);
  });
  document.querySelectorAll(".pref-pane").forEach(function (pane) {
    pane.classList.toggle("active", pane.id === "prefsPane-" + name);
  });
}

$("prefsTabs").addEventListener("click", function (e) {
  var tab = e.target.closest(".pref-tab");
  if (tab) setPrefsTab(tab.dataset.preftab);
});

$("prefsExclude").addEventListener("input", function () {
  updatePrefsCount(this.value);
});

function updatePrefsCount(raw) {
  var count = raw.split(";").map(function (s) { return s.trim(); }).filter(Boolean).length;
  $("prefsCount").textContent = count ? count + " exclusion" + (count === 1 ? "" : "s") + " active" : "No exclusions set";
}

function updateStorageUsage() {
  var QUOTA = 10 * 1024 * 1024; // 10 MB default for storage.local without unlimitedStorage
  $("prefsStorageText").textContent = "Calculating…";
  $("prefsStorageBar").style.width = "0%";
  $("prefsStorageBar").style.background = "#448";
  browser.storage.local.getBytesInUse(null).then(function (bytes) {
    var pct = Math.min(100, (bytes / QUOTA) * 100);
    var usedKb = (bytes / 1024).toFixed(1);
    var totalKb = (QUOTA / 1024).toFixed(0);
    $("prefsStorageText").textContent = usedKb + " KB used of " + totalKb + " KB (" + pct.toFixed(1) + "%)";
    $("prefsStorageBar").style.width = pct + "%";
    $("prefsStorageBar").style.background = pct >= 90 ? "#c33" : pct >= 70 ? "#e07b00" : "#448";
  }).catch(function () {
    $("prefsStorageText").textContent = "Storage usage unavailable.";
  });
}

$("prefsCancelBtn").addEventListener("click", function () {
  $("prefsBackdrop").classList.remove("open");
});

$("lmsTestBtn").addEventListener("click", function () {
  var host  = $("lmsHost").value.trim();
  var port  = $("lmsPort").value.trim();
  var https = $("lmsHttps").checked;
  var token = $("lmsToken").value.trim();
  var result = $("lmsTestResult");

  if (!host || !port || !token) {
    result.style.color = "#c33";
    result.textContent = "Host, port, and token are required.";
    return;
  }

  var scheme = https ? "https" : "http";
  var url = scheme + "://" + host + ":" + port + "/api/auth/device-key-login";

  result.style.color = "#888";
  result.textContent = "Testing…";

  var body = new URLSearchParams();
  body.append("key", token);

  fetch(url, { method: "POST", body: body })
    .then(function (resp) {
      if (resp.ok) {
        result.style.color = "#2a2";
        result.textContent = "✓ Connected successfully (HTTP " + resp.status + ")";
      } else {
        result.style.color = "#c33";
        result.textContent = "✗ Server returned HTTP " + resp.status;
      }
    })
    .catch(function (err) {
      result.style.color = "#c33";
      result.textContent = "✗ " + (err.message || "Connection failed");
    });
});

$("prefsBackdrop").addEventListener("click", function (e) {
  if (e.target === this) this.classList.remove("open");
});

$("prefsSaveBtn").addEventListener("click", function () {
  savePrefs($("prefsExclude").value);
  browser.storage.local.set({
    "lms_host":  $("lmsHost").value.trim(),
    "lms_port":  $("lmsPort").value.trim(),
    "lms_https": $("lmsHttps").checked,
    "lms_token": $("lmsToken").value.trim()
  });
  $("prefsBackdrop").classList.remove("open");
  renderRequestList();
});

/* ── Preferences Import / Export ── */

function buildPrefsSnapshot() {
  return {
    version:    1,
    exportedAt: new Date().toISOString(),
    exclusions: ($("prefsExclude").value || excludePatterns.join(";"))
                  .split(";").map(function (s) { return s.trim(); }).filter(Boolean),
    folders:    knownFolders,
    groups:     groupOrder.map(function (key) {
      var grp = groups[key] || {};
      return {
        key:         key,
        displayName: grp.displayName || key,
        type:        grp.type || "m3u8_vtt",
        folderId:    grp.folderId || "",
        created:     grp.created || "",
        requests:    grp.requests || []
      };
    })
  };
}

$("prefsExportJsonBtn").addEventListener("click", function () {
  var snap = buildPrefsSnapshot();
  var json = JSON.stringify(snap, null, 2);
  var blob = new Blob([json], { type: "application/json" });
  var url = URL.createObjectURL(blob);
  var a = document.createElement("a");
  a.href = url;
  a.download = "mediatracker-" + new Date().toISOString().slice(0, 10) + ".json";
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
});

$("prefsExportMdBtn").addEventListener("click", function () {
  var snap = buildPrefsSnapshot();
  var lines = [
    "# Media Tracker Preferences Export",
    "",
    "_Exported: " + new Date().toLocaleString() + "_",
    "",
    "## Exclusions",
    ""
  ];

  if (snap.exclusions.length) {
    snap.exclusions.forEach(function (e) { lines.push("- `" + e + "`"); });
  } else {
    lines.push("_None._");
  }

  lines.push("", "## Known Folders", "");
  if (snap.folders.length) {
    lines.push("| Name | ID | Info URL |");
    lines.push("|------|----|----------|");
    snap.folders.forEach(function (f) {
      lines.push("| " + f.name + " | `" + f.id + "` | " + (f.info_url || "-") + " |");
    });
  } else {
    lines.push("_None._");
  }

  lines.push("", "## Groups", "");
  if (snap.groups.length) {
    lines.push("| Group | Type | Folder | Items |");
    lines.push("|-------|------|--------|-------|");
    snap.groups.forEach(function (g) {
      var folder = folderById(g.folderId);
      lines.push("| " + g.displayName + " | " + g.type + " | " +
                 (folder ? folder.name : (g.folderId || "-")) + " | " +
                 g.requests.length + " |");
    });
    // Detail per group
    snap.groups.forEach(function (g) {
      if (!g.requests.length) return;
      lines.push("", "### " + g.displayName, "");
      lines.push("| # | Type | URL | Method | Origin | Referer |");
      lines.push("|---|------|-----|--------|--------|---------|");
      g.requests.forEach(function (r, i) {
        lines.push("| " + (i + 1) + " | " + (r.mediaType || r.category || "-") +
                   " | `" + (r.url || "") + "` | " + (r.method || "-") +
                   " | " + ((r.originHeader && r.originHeader !== "-") ? r.originHeader : (resolveOrigin(r) || "-")) +
                   " | " + ((r.referer && r.referer !== "-") ? r.referer : "-") + " |");
      });
    });
  } else {
    lines.push("_No groups._");
  }

  var md = lines.join("\n");
  navigator.clipboard.writeText(md).then(function () {
    var btn = $("prefsExportMdBtn");
    var prev = btn.textContent;
    btn.textContent = "Copied!";
    setTimeout(function () { btn.textContent = prev; }, 1500);
  }).catch(function () {
    alert("Clipboard write failed.\n\n" + md);
  });
});

$("prefsImportJsonBtn").addEventListener("click", function () {
  $("prefsImportError").style.display = "none";
  $("prefsImportFile").value = "";
  $("prefsImportFile").click();
});

$("prefsImportFile").addEventListener("change", function () {
  var file = this.files[0];
  if (!file) return;
  var reader = new FileReader();
  reader.onload = function (e) { runImport(e.target.result); };
  reader.onerror = function () {
    var errEl = $("prefsImportError");
    errEl.textContent = "Could not read file.";
    errEl.style.display = "";
  };
  reader.readAsText(file);
});

function runImport(raw) {
  var errEl = $("prefsImportError");
  errEl.style.display = "none";
  raw = (raw || "").trim();
  if (!raw) return;

  var snap;
  try { snap = JSON.parse(raw); } catch (e) {
    errEl.textContent = "Invalid JSON — could not parse.";
    errEl.style.display = "";
    return;
  }

  if (snap.version !== 1) {
    errEl.textContent = "Unrecognised format (expected version 1).";
    errEl.style.display = "";
    return;
  }

  var summary = [];

  // Restore exclusions
  if (Array.isArray(snap.exclusions)) {
    var excStr = snap.exclusions.join(";");
    $("prefsExclude").value = excStr;
    savePrefs(excStr);
    updatePrefsCount(excStr);
    summary.push(snap.exclusions.length + " exclusion(s)");
  }

  // Restore folders (merge — skip duplicates by id)
  if (Array.isArray(snap.folders)) {
    var added = 0;
    snap.folders.forEach(function (f) {
      if (!f.id || !f.name) return;
      if (!folderById(f.id)) {
        knownFolders.push({
          id:       f.id,
          name:     f.name,
          rating:   f.rating   != null ? f.rating   : 0,
          info_url: f.info_url || "",
          preview:  f.preview  || ""
        });
        added++;
      }
    });
    if (added) {
      knownFolders.sort(function (a, b) { return a.name.localeCompare(b.name); });
      saveKnownFolders();
      renderFolderDropdown();
      renderPrefsFolderList();
      summary.push(added + " folder(s)");
    }
  }

  // Restore groups via background (sequential, skip duplicates)
  if (Array.isArray(snap.groups) && snap.groups.length) {
    var toCreate = snap.groups.slice();
    var created = 0;

    function importNext(i) {
      if (i >= toCreate.length) {
        // Restore requests for each successfully imported group
        var pending = 0;
        toCreate.forEach(function (g) {
          if (!g.requests || !g.requests.length) return;
          var targetKey = g.folderId ? (g.displayName + "~" + g.folderId) : g.displayName;
          if (!groups[targetKey]) return;
          pending += g.requests.length;
          g.requests.forEach(function (r) {
            browser.runtime.sendMessage(
              { action: "group-add-item", groupName: targetKey, request: r },
              function () {
                pending--;
                if (pending === 0) {
                  loadGroups();
                  summary.push(created + " group(s)");
                  alert("Imported: " + summary.join(", ") + ".");
                }
              }
            );
          });
        });
        if (pending === 0) {
          loadGroups();
          summary.push(created + " group(s)");
          alert("Imported: " + summary.join(", ") + ".");
        }
        return;
      }
      var g = toCreate[i];
      browser.runtime.sendMessage(
        { action: "group-create", name: g.displayName || g.key, type: g.type, folderId: g.folderId || "" },
        function (res) { if (res && res.created) created++; importNext(i + 1); }
      );
    }
    importNext(0);
  } else {
    alert("Imported: " + (summary.join(", ") || "nothing") + ".");
  }
}

/* ── Folder import inside Preferences ── */

function renderPrefsFolderList() {
  var list  = $("prefsFolderList");
  var empty = $("prefsFolderEmpty");
  // Remove old rows
  var rows = list.querySelectorAll(".pref-folder-row");
  for (var i = 0; i < rows.length; i++) rows[i].remove();

  if (!knownFolders.length) {
    empty.style.display = "";
    return;
  }
  empty.style.display = "none";

  knownFolders.forEach(function (f) {
    var row = document.createElement("div");
    row.className = "pref-folder-row";

    if (f.preview) {
      var img = document.createElement("img");
      img.src = "data:image/jpeg;base64," + f.preview;
      img.alt = f.name;
      row.appendChild(img);
    }

    var nameSpan = document.createElement("span");
    nameSpan.className = "pf-name";
    nameSpan.title = f.name;   // full name on hover
    nameSpan.textContent = f.name.length > 32 ? f.name.slice(0, 32) + "…" : f.name;

    var idSpan = document.createElement("span");
    idSpan.className = "pf-id";
    idSpan.textContent = f.id;

    var delBtn = document.createElement("button");
    delBtn.textContent = "×";
    delBtn.title = "Remove folder";
    (function (fid, fname) {
      delBtn.addEventListener("click", function () {
        var affected = groupOrder.filter(function (n) {
          return (groups[n] || {}).folderId === fid;
        });

        var doDelete = function (clearGroups) {
          if (clearGroups) {
            browser.runtime.sendMessage({ action: "groups-clear-folder", folderId: fid }, function () {
              knownFolders = knownFolders.filter(function (x) { return x.id !== fid; });
              saveKnownFolders();
              renderFolderDropdown();
              renderPrefsFolderList();
              loadGroups();
            });
          } else {
            knownFolders = knownFolders.filter(function (x) { return x.id !== fid; });
            saveKnownFolders();
            renderFolderDropdown();
            renderPrefsFolderList();
            renderGroups();
          }
        };

        if (affected.length) {
          var msg = "\"" + fname + "\" is still assigned to " + affected.length +
                    " group" + (affected.length === 1 ? "" : "s") + " (" +
                    affected.slice(0, 3).join(", ") + (affected.length > 3 ? "…" : "") +
                    ").\n\nAlso clear the folder assignment from those groups?";
          doDelete(confirm(msg));
        } else {
          doDelete(false);
        }
      });
    })(f.id, f.name);

    row.appendChild(nameSpan);
    row.appendChild(idSpan);
    row.appendChild(delBtn);
    list.appendChild(row);
  });
}

$("prefsCleanFoldersBtn").addEventListener("click", function () {
  var usedIds = {};
  groupOrder.forEach(function (key) {
    var fid = (groups[key] || {}).folderId;
    if (fid) usedIds[fid] = true;
  });
  var unused = knownFolders.filter(function (f) { return !usedIds[f.id]; });
  if (!unused.length) { alert("All folders have groups — nothing to remove."); return; }
  if (!confirm("Remove " + unused.length + " folder" + (unused.length === 1 ? "" : "s") + " with no groups?")) return;
  var removeIds = {};
  unused.forEach(function (f) { removeIds[f.id] = true; });
  knownFolders = knownFolders.filter(function (f) { return !removeIds[f.id]; });
  saveKnownFolders();
  renderFolderDropdown();
  renderPrefsFolderList();
});

$("prefsFolderImportBtn").addEventListener("click", function () {
  var errEl = $("prefsFolderError");
  errEl.style.display = "none";
  var raw = $("prefsFolderPaste").value.trim();
  if (!raw) return;

  var data;
  try {
    var json = decodeURIComponent(escape(atob(raw)));
    data = JSON.parse(json);
  } catch (e) {
    errEl.textContent = "Invalid base64 or JSON — could not decode.";
    errEl.style.display = "";
    return;
  }

  if (!data.id || !data.name) {
    errEl.textContent = "Missing required fields: id and name.";
    errEl.style.display = "";
    return;
  }

  // Find existing folder by id
  var idx = -1;
  for (var i = 0; i < knownFolders.length; i++) {
    if (knownFolders[i].id === data.id) { idx = i; break; }
  }

  if (idx !== -1) {
    // Update existing folder
    knownFolders[idx].name     = data.name;
    knownFolders[idx].rating   = data.rating   != null ? data.rating   : 0;
    knownFolders[idx].info_url = data.info_url || "";
    knownFolders[idx].preview  = data.preview  || "";
  } else {
    // Add new folder
    knownFolders.push({
      id:       data.id,
      name:     data.name,
      rating:   data.rating   != null ? data.rating   : 0,
      info_url: data.info_url || "",
      preview:  data.preview  || ""
    });
  }

  knownFolders.sort(function (a, b) { return a.name.localeCompare(b.name); });
  saveKnownFolders();
  renderFolderDropdown();
  renderPrefsFolderList();
  $("prefsFolderPaste").value = "";
});


$("addGroupBtn").addEventListener("click", function () {
  var name = $("newGroupInput").value.trim();
  var type = $("newGroupType").value;
  if (!name) return;
  if (name.includes("~")) { alert("Group name cannot contain '~'."); return; }
  browser.runtime.sendMessage({ action: "group-create", name: name, type: type, folderId: defaultFolderId }, function (res) {
    if (res && res.created) {
      touchedGroups.add(res.created);
      $("newGroupInput").value = "";
      loadGroups();
      if (defaultFolderId) {
        requestAnimationFrame(function () {
          var hdr = document.getElementById(defaultFolderId);
          if (hdr) hdr.scrollIntoView({ block: "start" });
        });
      }
    }
  });
});

$("newGroupInput").addEventListener("keydown", function (e) {
  if (e.key === "Enter") $("addGroupBtn").click();
});

$("clearLogBtn").addEventListener("click", function () {
  browser.runtime.sendMessage({ action: "clearLog" }, function () {
    requestLog = [];
    selectedRequest = null;
    renderRequestList();
    renderDetail();
    updateSummary();
  });
});

$("pauseBtn").addEventListener("click", function () {
  browser.runtime.sendMessage({ action: "pause" }, function (res) {
    isPaused = res.paused;
    $("pauseBtn").textContent = isPaused ? "Resume" : "Pause";
    $("pauseBtn").style.background = isPaused ? "#ffc107" : "";
    $("pauseBtn").style.borderColor = isPaused ? "#e0a800" : "";
  });
});

/* ═══════════════════════════ Split-button menus ════════════════ */
function closeSplitMenus() {
  $("exportMenu").classList.remove("open");
  $("clearMenu").classList.remove("open");
}

document.addEventListener("click", function (e) {
  if (!e.target.closest(".split-btn")) closeSplitMenus();
});

$("exportMenuToggle").addEventListener("click", function (e) {
  e.stopPropagation();
  var open = $("exportMenu").classList.toggle("open");
  if (open) $("clearMenu").classList.remove("open");
});

$("clearMenuToggle").addEventListener("click", function (e) {
  e.stopPropagation();
  var open = $("clearMenu").classList.toggle("open");
  if (open) $("exportMenu").classList.remove("open");
});

/* ── Export helpers ── */
function buildExportData() {
  var filledGroups = groupOrder.filter(function (name) {
    return ((groups[name] || {}).requests || []).length > 0;
  });
  return filledGroups;
}

function doExportJson() {
  var filledGroups = buildExportData();
  if (!filledGroups.length) { alert("No groups have items yet."); return; }

  var data = filledGroups.map(function (name) {
    var grp = groups[name] || {};
    return {
      n:         grp.displayName || name,
      t:         grp.type || "m3u8_vtt",
      folder_id: grp.folderId || "",
      items: (grp.requests || []).map(function (r) {
        return {
          t:           r.mediaType || r.category || r.type || "",
          url:         r.url || "",
          method:      r.method || "",
          origin:      (r.originHeader && r.originHeader !== "-") ? r.originHeader : resolveOrigin(r),
          referer:     (r.referer && r.referer !== "-") ? r.referer : "",
          originUrl:   (r.originUrl && r.originUrl !== "-") ? r.originUrl : "",
          documentUrl: (r.documentUrl && r.documentUrl !== "-") ? r.documentUrl : ""
        };
      })
    };
  });

  var json = JSON.stringify(data);
  var b64  = btoa(unescape(encodeURIComponent(json)));
  navigator.clipboard.writeText(b64).then(function () {
    var btn = $("exportAllBtn");
    var prev = btn.textContent;
    btn.textContent = "Copied!";
    setTimeout(function () { btn.textContent = prev; }, 1500);
  }).catch(function () {
    alert("Clipboard write failed. Here is the export:\n\n" + b64);
  });
}

function doExportMd() {
  var filledGroups = buildExportData();
  if (!filledGroups.length) { alert("No groups have items yet."); return; }

  var lines = ["# Media Tracker Export", "",
               "_Generated: " + new Date().toLocaleString() + "_", ""];

  filledGroups.forEach(function (name) {
    var grp = groups[name] || {};
    var reqs = grp.requests || [];
    lines.push("## " + (grp.displayName || name) + " (" + (grp.type || "m3u8_vtt") + ")");
    if (grp.folderId) {
      var f = folderById(grp.folderId);
      lines.push("_Folder: " + (f ? f.name : "Unknown") + " (" + grp.folderId + ")_");
    }
    lines.push("");
    if (!reqs.length) {
      lines.push("_No items assigned._");
    } else {
      lines.push("| # | Type | URL | Method | Origin | Referer |");
      lines.push("|---|------|-----|--------|--------|---------|");
      reqs.forEach(function (r, i) {
        var cols = [
          String(i + 1),
          r.mediaType || r.category || "-",
          r.url ? "`" + r.url + "`" : "-",
          r.method || "-",
          (r.originHeader && r.originHeader !== "-") ? r.originHeader : (resolveOrigin(r) || "-"),
          (r.referer && r.referer !== "-") ? r.referer : "-"
        ];
        lines.push("| " + cols.join(" | ") + " |");
      });
    }
    lines.push("");
  });

  var md = lines.join("\n");
  var ts = new Date().toISOString().slice(0, 16).replace("T", "_").replace(":", "-");
  var blob = new Blob([md], { type: "text/markdown" });
  var url = URL.createObjectURL(blob);
  var a = document.createElement("a");
  a.href = url;
  a.download = "mediatracker-" + ts + ".md";
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

// Main Export button = JSON (default action)
$("exportAllBtn").addEventListener("click", doExportJson);
// Menu items
$("exportJsonBtn").addEventListener("click", function () { closeSplitMenus(); doExportJson(); });
$("exportMdBtn").addEventListener("click",   function () { closeSplitMenus(); doExportMd(); });
$("sendToServerBtn").addEventListener("click", function () {
  closeSplitMenus();
  var filled = buildExportData();
  if (!filled.length) { alert("No groups have items yet."); return; }
  var payloads = filled.map(function (name) { return buildGroupPayload(name, groups[name] || {}); });
  openQueueWindow(payloads);
});

/* ── Clear helpers ── */
function doClearFilled() {
  var filled = groupOrder.filter(function (name) {
    return ((groups[name] || {}).requests || []).length > 0;
  });
  if (!filled.length) { alert("No filled groups to clear."); return; }
  if (!confirm("Delete " + filled.length + " filled group" + (filled.length === 1 ? "" : "s") + "? Empty groups will remain.")) return;
  var done = 0;
  filled.forEach(function (name) {
    browser.runtime.sendMessage({ action: "group-delete", name: name }, function () {
      done++;
      if (done === filled.length) loadGroups();
    });
  });
}

function doClearAll() {
  if (!groupOrder.length) return;
  if (!confirm("Delete all groups? This cannot be undone.")) return;
  var pending = groupOrder.slice();
  var done = 0;
  pending.forEach(function (name) {
    browser.runtime.sendMessage({ action: "group-delete", name: name }, function () {
      done++;
      if (done === pending.length) loadGroups();
    });
  });
}

// Main Clear button = clear filled (most common action)
$("clearFilledBtn").addEventListener("click", doClearFilled);
// Menu items
$("clearFilledMenuBtn").addEventListener("click", function () { closeSplitMenus(); doClearFilled(); });
$("clearGroupsBtn").addEventListener("click",    function () { closeSplitMenus(); doClearAll(); });

$("generateBtn").addEventListener("click", openGenerateDialog);

/* ═══════════════════════════ Generate dialog ════════════════ */
function pad2(n) { return String(n).padStart(2, "0"); }

function openGenerateDialog() {
  // Populate season dropdown 01–99
  var seasonSel = $("genSeason");
  var epFromSel = $("genEpFrom");
  var epToSel   = $("genEpTo");

  if (!seasonSel.options.length) {
    for (var s = 1; s <= 99; s++) {
      var o = document.createElement("option");
      o.value = s;
      o.textContent = pad2(s);
      seasonSel.appendChild(o);
    }
  }

  // Rebuild episode dropdowns each open so "to" min stays in sync
  epFromSel.innerHTML = "";
  epToSel.innerHTML   = "";
  for (var e = 1; e <= 99; e++) {
    var of = document.createElement("option");
    of.value = e; of.textContent = pad2(e);
    epFromSel.appendChild(of);

    var ot = document.createElement("option");
    ot.value = e; ot.textContent = pad2(e);
    epToSel.appendChild(ot);
  }
  // Default "to" to episode 12
  epToSel.value = 12;

  updateGenPreview();
  $("generateBackdrop").classList.add("open");
}

function updateGenPreview() {
  var s    = parseInt($("genSeason").value, 10);
  var from = parseInt($("genEpFrom").value, 10);
  var to   = parseInt($("genEpTo").value, 10);
  var type = $("genType").value;
  var ext  = $("genExtension").value.trim();
  if (to < from) to = from;

  var names = [];
  for (var e = from; e <= Math.min(to, from + 4); e++) {
    var base = "S" + pad2(s) + "E" + pad2(e) + ext;
    if (type === "m3u8_audio_vtt") {
      names.push(base + "  " + base + "-A");
    } else if (type === "m3u8_audio") {
      names.push(base + "-A");
    } else {
      names.push(base);
    }
  }
  var total = Math.max(0, to - from + 1);
  var groupCount = type === "m3u8_audio_vtt" ? total * 2 : total;
  var preview = names.join("  ");
  if (total > 5) preview += "  … (" + groupCount + " groups total)";
  $("genPreview").textContent = preview || "—";
}

["genSeason", "genEpFrom", "genEpTo", "genType"].forEach(function (id) {
  $(id).addEventListener("change", function () {
    var from = parseInt($("genEpFrom").value, 10);
    var to   = parseInt($("genEpTo").value, 10);
    if (id === "genEpFrom" && to < from) $("genEpTo").value = from;
    if (id === "genEpTo"   && to < from) $("genEpTo").value = from;
    updateGenPreview();
  });
});

$("genExtension").addEventListener("input", updateGenPreview);

$("genCancelBtn").addEventListener("click", function () {
  $("generateBackdrop").classList.remove("open");
});

// Close on backdrop click
$("generateBackdrop").addEventListener("click", function (e) {
  if (e.target === this) this.classList.remove("open");
});

$("genConfirmBtn").addEventListener("click", function () {
  var s    = parseInt($("genSeason").value, 10);
  var from = parseInt($("genEpFrom").value, 10);
  var to   = parseInt($("genEpTo").value, 10);
  var type = $("genType").value;
  var ext  = $("genExtension").value.trim();
  if (to < from) to = from;
  if (ext.includes("~")) { alert("Extension cannot contain '~'."); return; }

  // Build list of {name, type} pairs
  var entries = [];
  for (var e = from; e <= to; e++) {
    var base = "S" + pad2(s) + "E" + pad2(e) + ext;
    if (type === "m3u8_audio_vtt") {
      entries.push({ name: base,       type: "m3u8_vtt" });
      entries.push({ name: base + "-A", type: "m3u8_audio" });
    } else if (type === "m3u8_audio") {
      entries.push({ name: base + "-A", type: "m3u8_audio" });
    } else {
      entries.push({ name: base, type: type });
    }
  }

  // Send sequentially so each createGroup sees the updated groupOrder
  function sendNext(i) {
    if (i >= entries.length) {
      $("generateBackdrop").classList.remove("open");
      loadGroups();
      if (defaultFolderId) {
        requestAnimationFrame(function () {
          var hdr = document.getElementById(defaultFolderId);
          if (hdr) hdr.scrollIntoView({ block: "start" });
        });
      }
      return;
    }
    browser.runtime.sendMessage(
      { action: "group-create", name: entries[i].name, type: entries[i].type, folderId: defaultFolderId },
      function (res) { if (res && res.created) touchedGroups.add(res.created); sendNext(i + 1); }
    );
  }
  sendNext(0);
});

$("filterSelect").addEventListener("change", function () {
  var val = this.value;
  browser.storage.local.set({ "mediatracker_filter": val });
  // Push filter to background, then clear the log so it refills with matching items only
  browser.runtime.sendMessage({ action: "set-filter", filter: val }, function () {
    browser.runtime.sendMessage({ action: "clearLog" }, function () {
      requestLog = [];
      selectedRequest = null;
      renderRequestList();
      renderDetail();
      updateSummary();
    });
  });
});
$("searchInput").addEventListener("input", renderRequestList);

// Filter and exclusions are restored inside initApp() — kick off boot
initApp();

/* ═══════════════════════════ Summary ════════════════════════ */
function updateSummary() {
  var total  = requestLog.length;
  var media  = requestLog.filter(function (r) { return r.mediaType; }).length;
  var gCount = groupOrder.length;
  $("summaryBar").textContent =
    "Requests: " + total + "  |  Media: " + media + "  |  Groups: " + gCount +
    (isPaused ? "  |  PAUSED" : "");
}

/* ═══════════════════════ Queue / Send to Server ═══════════════════════ */

var queueWindowId = null;

function buildGroupPayload(name, grp) {
  var folder = folderById(grp.folderId || "");
  return {
    key:        name,
    displayName: grp.displayName || name,
    type:       grp.type || "m3u8_vtt",
    folderId:   grp.folderId || "",
    folderName: folder ? folder.name : (grp.folderId || "No Folder"),
    requests:   (grp.requests || []).map(function (r) {
      return {
        url:         r.url || "",
        mediaType:   r.mediaType || "",
        category:    r.category || "",
        originHeader:(r.originHeader && r.originHeader !== "-") ? r.originHeader : "",
        referer:     (r.referer && r.referer !== "-") ? r.referer : "",
        originUrl:   (r.originUrl && r.originUrl !== "-") ? r.originUrl : "",
        documentUrl: (r.documentUrl && r.documentUrl !== "-") ? r.documentUrl : ""
      };
    })
  };
}

function openQueueWindow(payloads) {
  // Try to reuse existing queue window
  if (queueWindowId !== null) {
    browser.windows.get(queueWindowId).then(function () {
      browser.windows.update(queueWindowId, { focused: true });
      browser.runtime.sendMessage({ action: "queue-add", items: payloads }).catch(function () {});
    }).catch(function () {
      queueWindowId = null;
      openQueueWindow(payloads);
    });
    return;
  }

  browser.windows.create({
    url:    browser.runtime.getURL("queue.html"),
    type:   "popup",
    width:  620,
    height: 520
  }).then(function (win) {
    queueWindowId = win.id;
    // Give the window a moment to init before sending items
    setTimeout(function () {
      browser.runtime.sendMessage({ action: "queue-add", items: payloads }).catch(function () {});
    }, 800);
  });
}

// Listen for completion signals from the queue window
browser.runtime.onMessage.addListener(function (msg) {
  if (msg.action === "queue-group-done") {
    // Everything succeeded — remove the group entirely so the user doesn't have to manage it
    browser.runtime.sendMessage({ action: "group-delete", name: msg.groupKey }, function () {
      touchedGroups.delete(msg.groupKey);
      loadGroups();
    });
  } else if (msg.action === "queue-group-failed") {
    // Keep the group but clear its items so they can be re-assigned and re-sent
    browser.runtime.sendMessage({ action: "group-clear-items", name: msg.groupKey }, function () {
      touchedGroups.add(msg.groupKey);
      loadGroups();
    });
  }
});

/* ═══════════════════════════ Util ════════════════════════════ */
function truncate(s, n) {
  return (s && s.length > n) ? s.slice(0, n) + "…" : (s || "");
}

// Resolve the best origin string for a request, stripping to scheme+host
function resolveOrigin(r) {
  var raw = (r.originUrl && r.originUrl !== "-") ? r.originUrl
          : (r.documentUrl && r.documentUrl !== "-") ? r.documentUrl
          : "";
  if (!raw) return "";
  try { return new URL(raw).origin; } catch(e) { return raw; }
}

// Collapse middle path segments: https://host/.../filename.ext
function smartUrl(url) {
  if (!url) return "";
  var parsed;
  try { parsed = new URL(url); } catch(e) { return truncate(url, 80); }

  var origin   = parsed.origin;                          // https://host
  var pathname = parsed.pathname;
  var segments = pathname.split("/").filter(Boolean);    // drop empty strings

  if (segments.length <= 2) return url;                  // short enough, show as-is

  var filename = segments[segments.length - 1];
  return origin + "/…/" + filename;
}
