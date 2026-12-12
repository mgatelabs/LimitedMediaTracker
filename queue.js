/* ═══════════════════════════════════════════════════════════
   queue.js  –  Send Queue for Limited Media Tracker
   ═══════════════════════════════════════════════════════════ */

var lmsHost  = "";
var lmsPort  = "";
var lmsHttps = false;
var lmsToken = "";
var lmsJwt   = null;

var queueItems = [];
var pollTimer  = null;
var POLL_MS    = 5000;
var emptyEl    = null;  // cached reference — survives innerHTML clears

// Only one fixer job may be in-flight at a time across all items
var fixerRunning = false;

/* ── QueueItem shape ──────────────────────────────────────────
  {
    id:          string,
    name:        string,
    folderId:    string,
    folderName:  string,
    jobs: [
      {
        slot:           "m3u8"|"vtt"|"file"|"mp4"|"mp3"|"fix",
        fileName:       string,
        candidates:     [{url, origin, referer}],  // empty for fix jobs
        candidateIndex: number,
        state:          "pending"|"waiting"|"sending"|"queued"|"running"|"done"|"failed"|"skipped",
        taskId:         number|null,
        progress:       number,
        errorMsg:       string
      }
    ],
    fixJob:      null | { state, taskId, progress, errorMsg },  // folder-scoped: shared by every item in the folder
    overallState: "pending"|"running"|"done"|"failed"
  }
─────────────────────────────────────────────────────────────── */

function $(id) { return document.getElementById(id); }

/* ══════════════════════════════════════════════════════════════
   Init
══════════════════════════════════════════════════════════════ */
document.addEventListener("DOMContentLoaded", function () {
  emptyEl = $("queueEmpty");
  browser.storage.local.get(["lms_host","lms_port","lms_https","lms_token"], function (d) {
    lmsHost  = (d["lms_host"]  || "").trim();
    lmsPort  = (d["lms_port"]  || "").trim();
    lmsHttps = !!d["lms_https"];
    lmsToken = (d["lms_token"] || "").trim();

    if (!lmsHost || !lmsPort || !lmsToken) {
      $("noConfigMsg").style.display = "block";
      $("sendAllBtn").disabled = true;
    }

    renderQueue();
    startPoller();
  });

  $("sendAllBtn").addEventListener("click", function () {
    queueItems.forEach(function (item) {
      if (item.overallState === "pending" || item.overallState === "failed") {
        item.overallState = "pending";
        item.jobs.forEach(function (job) {
          if (job.state === "failed" || job.state === "pending") {
            job.state = "pending";
            job.taskId = null;
            job.progress = 0;
            job.errorMsg = "";
            job.candidateIndex = 0;
          }
        });
      }
    });
    // Note: the fix job is deliberately NOT re-armed here. It runs only when
    // the user explicitly clicks Fix Folder, and a failed fix must be removed
    // and re-added rather than auto-retried.
    saveQueue();
    renderQueue();
    tick();
  });

  $("clearDoneBtn").addEventListener("click", function () {
    queueItems = queueItems.filter(function (item) { return item.overallState !== "done"; });
    saveQueue();
    renderQueue();
  });

  $("clearFailedBtn").addEventListener("click", function () {
    queueItems = queueItems.filter(function (item) { return item.overallState !== "failed"; });
    saveQueue();
    renderQueue();
  });

  browser.runtime.onMessage.addListener(function (msg) {
    if (msg.action === "queue-add") {
      addToQueue(msg.items);
      return Promise.resolve({ ok: true });
    }
    if (msg.action === "queue-ping") {
      return Promise.resolve({ ok: true });
    }
  });
});

/* ══════════════════════════════════════════════════════════════
   Fixer job factory
══════════════════════════════════════════════════════════════ */
function makeFixer() {
  return { state: "pending", taskId: null, progress: 0, errorMsg: "" };
}

/* Fix jobs are folder-scoped: one shared object across every item in the
   folder, so the Fix Folder button lives in the folder toolbar. */
function itemsInFolder(fid) {
  return queueItems.filter(function (it) { return it.folderId === fid; });
}
function getFixJobFor(fid) {
  var list = itemsInFolder(fid);
  for (var i = 0; i < list.length; i++) if (list[i].fixJob) return list[i].fixJob;
  return null;
}
function setFixJobFor(fid, fix) {
  itemsInFolder(fid).forEach(function (it) { it.fixJob = fix; });
}

/* ══════════════════════════════════════════════════════════════
   Build queue items from group data
══════════════════════════════════════════════════════════════ */
function buildQueueItem(grp) {
  var name     = grp.displayName || grp.key;
  var type     = grp.type || "m3u8_vtt";
  var requests = grp.requests || [];
  var jobs     = [];

  if (type === "m3u8_vtt") {
    var m3u8Reqs = requests.filter(function (r) {
      return r.category === "STREAM" || r.mediaType === "STREAM" || /\.m3u8|\.mpd|master/i.test(r.url || "");
    });
    if (m3u8Reqs.length) jobs.push(makeJob("m3u8", name, m3u8Reqs));

    var vttReqs = requests.filter(function (r) {
      return r.category === "SUBTITLE" || r.mediaType === "SUBTITLE" || /\.vtt/i.test(r.url || "");
    });
    if (vttReqs.length) jobs.push(makeJob("vtt", name, vttReqs));

  } else if (type === "m3u8" || type === "m3u8_audio") {
    var streamReqs = requests.filter(function (r) {
      return r.category === "STREAM" || r.mediaType === "STREAM" || /\.m3u8|\.mpd|master/i.test(r.url || "");
    });
    if (streamReqs.length) {
      // Use the group name as-is — it already carries any uniqueness
      // marker (e.g. "S01E05A"); the queue must not add a second suffix.
      jobs.push(makeJob("m3u8", name, streamReqs));
    }

  } else if (type === "vtt") {
    var vttOnlyReqs = requests.filter(function (r) {
      return r.category === "SUBTITLE" || r.mediaType === "SUBTITLE" || /\.vtt/i.test(r.url || "");
    });
    if (vttOnlyReqs.length) jobs.push(makeJob("vtt", name, vttOnlyReqs));

  } else if (type === "mp4") {
    var mp4Reqs = requests.filter(function (r) { return /\.mp4/i.test(r.url || ""); });
    if (mp4Reqs.length) jobs.push(makeJob("mp4", name, mp4Reqs));

  } else if (type === "mp3") {
    var mp3Reqs = requests.filter(function (r) { return /\.mp3/i.test(r.url || ""); });
    if (mp3Reqs.length) jobs.push(makeJob("mp3", name, mp3Reqs));

  } else {
    if (requests.length) jobs.push(makeJob("file", name, requests));
  }

  if (!jobs.length) return null;

  return {
    id:           grp.key,
    name:         name,
    folderId:     grp.folderId || "",
    folderName:   grp.folderName || grp.folderId || "No Folder",
    jobs:         jobs,
    overallState: "pending"
  };
}

function makeJob(slot, fileName, reqs) {
  return {
    slot:           slot,
    fileName:       fileName,
    candidates:     reqs.map(function (r) {
      return {
        url:     r.url || "",
        origin:  (r.originHeader && r.originHeader !== "-") ? r.originHeader : resolveOrigin(r),
        referer: (r.referer && r.referer !== "-") ? r.referer : ""
      };
    }),
    candidateIndex: 0,
    state:          "pending",
    taskId:         null,
    progress:       0,
    errorMsg:       ""
  };
}

function resolveOrigin(r) {
  var raw = (r.originUrl && r.originUrl !== "-") ? r.originUrl
          : (r.documentUrl && r.documentUrl !== "-") ? r.documentUrl : "";
  if (!raw) return "";
  try { return new URL(raw).origin; } catch(e) { return raw; }
}

/* ══════════════════════════════════════════════════════════════
   Add items to queue
══════════════════════════════════════════════════════════════ */
function addToQueue(grpList) {
  var added = 0;
  grpList.forEach(function (grp) {
    var existing = queueItems.find(function (qi) { return qi.id === grp.key; });
    if (existing && existing.overallState !== "failed") return;
    if (existing) queueItems = queueItems.filter(function (qi) { return qi.id !== grp.key; });

    var item = buildQueueItem(grp);
    if (item) { queueItems.push(item); added++; }
  });

  if (added) { saveQueue(); renderQueue(); tick(); }
}

/* ══════════════════════════════════════════════════════════════
   LMS auth
══════════════════════════════════════════════════════════════ */
function lmsBase() {
  return (lmsHttps ? "https" : "http") + "://" + lmsHost + ":" + lmsPort;
}

function getJwt() {
  if (lmsJwt) { console.log("[LMT] getJwt: using cached JWT"); return Promise.resolve(lmsJwt); }
  var url = lmsBase() + "/api/auth/device-key-login";
  console.log("[LMT] getJwt: authenticating →", url);
  var body = new URLSearchParams();
  body.append("key", lmsToken);
  return fetch(url, { method: "POST", body: body })
    .then(function (resp) {
      console.log("[LMT] getJwt: response", resp.status);
      if (!resp.ok) throw new Error("Auth failed: HTTP " + resp.status);
      return resp.json();
    })
    .then(function (data) {
      lmsJwt = data.token;
      if (!lmsJwt) throw new Error("No token in auth response: " + JSON.stringify(data));
      console.log("[LMT] getJwt: token acquired");
      return lmsJwt;
    })
    .catch(function (err) {
      console.error("[LMT] getJwt failed:", err.message);
      throw err;
    });
}

function lmsFetch(path, init) {
  return getJwt().then(function (jwt) {
    init = init || {};
    init.headers = Object.assign({}, init.headers || {}, { "Authorization": "Bearer " + jwt });
    return fetch(lmsBase() + path, init).then(function (resp) {
      if (resp.status === 401) {
        lmsJwt = null;
        return getJwt().then(function (jwt2) {
          init.headers["Authorization"] = "Bearer " + jwt2;
          return fetch(lmsBase() + path, init);
        });
      }
      return resp;
    });
  });
}

/* ══════════════════════════════════════════════════════════════
   Send a media job
══════════════════════════════════════════════════════════════ */
function sendJob(item, job) {
  job.state = "sending";
  job.errorMsg = "";   // clear any stale retry/failure note from a prior candidate
  renderQueue();

  var candidate = job.candidates[job.candidateIndex];
  console.log("[LMT] sendJob:", job.fileName, "url:", candidate.url, "folderId:", item.folderId);
  var groupPayload = [{
    n:         job.fileName,
    t:         job.slot === "vtt" ? "vtt" : "m3u8",
    folder_id: item.folderId,
    items: [{
      t:       job.slot === "vtt" ? "SUBTITLE" : "STREAM",
      url:     candidate.url,
      origin:  candidate.origin,
      referer: candidate.referer
    }]
  }];

  var json   = JSON.stringify(groupPayload);
  var b64    = btoa(unescape(encodeURIComponent(json)));
  var bundle = JSON.stringify({
    id: "action.download.tracker",
    args: { folder_id: item.folderId, payload: b64, dest: "primary", m3u8_meth: "ex", usehttp2: "0" }
  });

  var body = new URLSearchParams();
  body.append("bundle", bundle);

  return lmsFetch("/api/process/add/plugin", { method: "POST", body: body })
    .then(function (resp) {
      console.log("[LMT] sendJob response:", resp.status, job.fileName);
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      return resp.json();
    })
    .then(function (data) {
      console.log("[LMT] sendJob data:", JSON.stringify(data));
      var taskId = (data && data.task_id) || null;
      if (taskId) {
        job.taskId   = taskId;
        job.state    = "queued";
        job.progress = 0;
      } else {
        job.state    = "done";
        job.progress = 100;
        checkItemCompletion(item);
      }
    })
    .catch(function (err) {
      console.error("[LMT] sendJob error:", job.fileName, err.message);
      tryNextCandidate(item, job, err.message);
    });
}

function tryNextCandidate(item, job, reason) {
  job.candidateIndex++;
  if (job.candidateIndex < job.candidates.length) {
    job.state    = "pending";
    job.errorMsg = "Retrying: " + reason;
  } else {
    job.state    = "failed";
    job.errorMsg = reason;
    checkItemCompletion(item);
  }
}

/* ══════════════════════════════════════════════════════════════
   Send the fix-folder job
══════════════════════════════════════════════════════════════ */
function sendFixJob(item) {
  var fix = item.fixJob;
  fix.state = "sending";
  fixerRunning = true;
  renderQueue();

  var bundle = JSON.stringify({
    id: "action.folder.file_fixer",
    args: { folder_id: item.folderId, audio_suffix: "-A" }
  });

  var body = new URLSearchParams();
  body.append("bundle", bundle);

  return lmsFetch("/api/process/add/plugin", { method: "POST", body: body })
    .then(function (resp) {
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      return resp.json();
    })
    .then(function (data) {
      var taskId = (data && data.task_id) || null;
      if (taskId) {
        fix.taskId   = taskId;
        fix.state    = "queued";
        fix.progress = 0;
      } else {
        fix.state    = "done";
        fix.progress = 100;
        fixerRunning = false;
      }
    })
    .catch(function (err) {
      fix.state    = "failed";
      fix.errorMsg = err.message;
      fixerRunning = false;
    });
}

/* ══════════════════════════════════════════════════════════════
   Poll a job or fix job
══════════════════════════════════════════════════════════════ */
function pollJob(item, job) {
  return lmsFetch("/api/process/status/" + job.taskId, { method: "POST", body: new URLSearchParams() })
    .then(function (resp) {
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      return resp.json();
    })
    .then(function (data) {
      var d = data && data.task;
      if (!d.finished) job.state = d.waiting ? "queued" : "running";
      job.progress = Math.round((d.progress || 0) * 100) / 100;
      if (d.finished) {
        if (d.worked) {
          job.state    = "done";
          job.progress = 100;
          checkItemCompletion(item);
        } else if (d.failure) {
          tryNextCandidate(item, job, "Task failed on server");
        }
      }
    })
    .catch(function (err) {
      console.warn("Poll error for task", job.taskId, err.message);
    });
}

function pollFixJob(item) {
  var fix = item.fixJob;
  return lmsFetch("/api/process/status/" + fix.taskId, { method: "POST", body: new URLSearchParams() })
    .then(function (resp) {
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      return resp.json();
    })
    .then(function (data) {
      var d = data && data.task;
      if (!d.finished) fix.state = d.waiting ? "queued" : "running";
      fix.progress = Math.round((d.percent || 0) * 100) / 100;
      if (d.finished) {
        fixerRunning = false;
        if (d.worked) {
          fix.state    = "done";
          fix.progress = 100;
        } else if (d.failure) {
          fix.state    = "failed";
          fix.errorMsg = "Fix task failed on server";
        }
      }
    })
    .catch(function (err) {
      console.warn("Poll error for fix task", fix.taskId, err.message);
    });
}

/* ══════════════════════════════════════════════════════════════
   Item completion — fires after every job state change
══════════════════════════════════════════════════════════════ */
function checkItemCompletion(item) {
  var allDone  = item.jobs.every(function (j) { return j.state === "done" || j.state === "skipped"; });
  var anyFailed = item.jobs.some(function (j) { return j.state === "failed"; });
  var allSettled = item.jobs.every(function (j) {
    return j.state === "done" || j.state === "failed" || j.state === "skipped";
  });

  if (allDone) {
    item.overallState = "done";
    browser.runtime.sendMessage({ action: "queue-group-done", groupKey: item.id }).catch(function () {});
  } else if (anyFailed && allSettled) {
    item.overallState = "failed";
    browser.runtime.sendMessage({ action: "queue-group-failed", groupKey: item.id }).catch(function () {});
  }
}

/* ══════════════════════════════════════════════════════════════
   Tick
══════════════════════════════════════════════════════════════ */
/* Fix jobs are folder-scoped: advance the folder's shared fix job at most
   once per tick, using any item in the folder as the carrier. */
function advanceFolderFix(fid, promises) {
  var items = itemsInFolder(fid);
  if (!items.length) return;
  var item = items[0];
  var fix  = item.fixJob;
  if (!fix) return;
  if (fix.state === "pending" && !fixerRunning) {
    promises.push(sendFixJob(item));
  } else if (fix.state === "waiting") {
    // Another fixer was active when this was queued; try again now
    fix.state = "pending";
    if (!fixerRunning) promises.push(sendFixJob(item));
  } else if ((fix.state === "queued" || fix.state === "running") && fix.taskId) {
    promises.push(pollFixJob(item));
  }
}

function tick() {
  if (!lmsHost || !lmsPort || !lmsToken) {
    console.warn("[LMT] tick: LMS not configured — host:", lmsHost, "port:", lmsPort, "token:", lmsToken ? "set" : "missing");
    return;
  }
  console.log("[LMT] tick: items:", queueItems.length, "fixerRunning:", fixerRunning);

  var promises = [];

  // Folder-scoped fix jobs: one per folder, advanced regardless of the
  // per-item state (a done/failed item still has a pending/failed fix).
  var folders = [];
  queueItems.forEach(function (item) {
    if (item.folderId && folders.indexOf(item.folderId) === -1) folders.push(item.folderId);
  });
  folders.forEach(function (fid) {
    var fix = getFixJobFor(fid);
    if (fix && (fix.state === "pending" || fix.state === "waiting" ||
                fix.state === "sending" || fix.state === "queued" || fix.state === "running")) {
      advanceFolderFix(fid, promises);
    }
  });

  queueItems.forEach(function (item) {
    if (item.overallState === "done" || item.overallState === "failed") {
      return;
    }

    item.overallState = "running";

    item.jobs.forEach(function (job) {
      if (job.state === "pending") {
        promises.push(sendJob(item, job));
      } else if ((job.state === "queued" || job.state === "running") && job.taskId) {
        promises.push(pollJob(item, job));
      }
    });
  });

  if (promises.length) {
    Promise.all(promises).then(function () {
      saveQueue();
      renderQueue();
      updateStatusBar();
    });
  } else {
    updateStatusBar();
  }
}

function startPoller() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(function () { tick(); }, POLL_MS);
}

/* ══════════════════════════════════════════════════════════════
   Persistence
══════════════════════════════════════════════════════════════ */
function saveQueue() {
  // Queue is session-only — not persisted to storage
}

/* ══════════════════════════════════════════════════════════════
   Render
══════════════════════════════════════════════════════════════ */
function renderQueue() {
  var list = $("queueList");

  if (!queueItems.length) {
    list.innerHTML = "";
    list.appendChild(emptyEl);
    emptyEl.style.display = "block";
    return;
  }

  emptyEl.style.display = "none";

  var folderOrder = [];
  var byFolder = {};
  queueItems.forEach(function (item) {
    // Group by real folder ID — the fix job and all folder operations are
    // ID-scoped. (Grouping by display name here was a silent no-op for
    // Fix Folder, since setFixJobFor looks items up by folderId.)
    var fid = item.folderId || "";
    if (!byFolder[fid]) { byFolder[fid] = []; folderOrder.push(fid); }
    byFolder[fid].push(item);
  });

  list.innerHTML = "";
  folderOrder.forEach(function (fid) {
    var items = byFolder[fid];
    var hdr = document.createElement("div");
    hdr.className = "queue-folder-header";
    hdr.textContent = items[0].folderName || fid || "No Folder";
    list.appendChild(hdr);

    // ── Folder toolbar: Fix Folder + shared fix job status ──
    // The fixer only runs when the user starts it, and only while every
    // item in the folder is done — so new groups added to the folder keep
    // the button disabled until they finish too.
    var allDone = items.length > 0 && items.every(function (it) { return it.overallState === "done"; });
    var fix = items[0].fixJob;
    var toolbar = document.createElement("div");
    toolbar.className = "queue-folder-toolbar";

    // Enabled only when every item is done AND no fix job is present — so
    // the fixer never starts on its own, never overwrites an in-flight fix,
    // and a new group added to the folder re-locks it until that group is done.
    var canStart = allDone && !fix;
    var fixBtn = document.createElement("button");
    fixBtn.className = "queue-item-send";
    fixBtn.textContent = "Fix Folder";
    fixBtn.title = fix
      ? "A fix job is already here — remove it (×) to run a new one"
      : (allDone ? "Run file fixer for this folder" : "Available once every item in this folder is done");
    fixBtn.disabled = !canStart;
    fixBtn.addEventListener("click", (function (fid) {
      return function () {
        setFixJobFor(fid, makeFixer());
        saveQueue(); renderQueue(); tick();
      };
    })(fid));
    toolbar.appendChild(fixBtn);

    if (fix) {
      var chip = document.createElement("span");
      chip.className = "job-status " + fix.state;
      chip.textContent = fix.state;
      toolbar.appendChild(chip);
      if (fix.taskId) {
        var tid = document.createElement("span");
        tid.className = "job-taskid";
        tid.textContent = "#" + fix.taskId;
        toolbar.appendChild(tid);
      }
      if ((fix.state === "queued" || fix.state === "running") && fix.progress > 0) {
        var prog = document.createElement("span");
        prog.className = "job-progress";
        prog.textContent = fix.progress + "%";
        toolbar.appendChild(prog);
      }
      if (fix.errorMsg) {
        var err = document.createElement("span");
        err.className = "job-error";
        err.textContent = fix.errorMsg;
        toolbar.appendChild(err);
      }
      var fixRemove = document.createElement("button");
      fixRemove.className = "queue-item-remove";
      fixRemove.textContent = "×";
      fixRemove.title = "Remove the fix job (add it back with Fix Folder)";
      fixRemove.addEventListener("click", (function (fid) {
        return function () {
          var f = getFixJobFor(fid);
          if (f && (f.state === "queued" || f.state === "running" || f.state === "sending")) fixerRunning = false;
          setFixJobFor(fid, null);
          saveQueue(); renderQueue();
        };
      })(fid));
      toolbar.appendChild(fixRemove);
    }

    list.appendChild(toolbar);
    items.forEach(function (item) { list.appendChild(renderItem(item)); });
  });
}

function renderItem(item) {
  var card = document.createElement("div");
  card.className = "queue-item";
  card.id = "qi-" + item.id;

  /* ── header ── */
  var hdr = document.createElement("div");
  hdr.className = "queue-item-header";

  var nameEl = document.createElement("span");
  nameEl.className = "queue-item-name";
  nameEl.textContent = item.name;

  var statusChip = document.createElement("span");
  statusChip.className = "job-status " + item.overallState;
  statusChip.textContent = item.overallState;

  var sendBtn = document.createElement("button");
  sendBtn.className = "queue-item-send";
  sendBtn.textContent = "Send";
  sendBtn.disabled = item.overallState === "running" || item.overallState === "done";
  sendBtn.addEventListener("click", (function (it) {
    return function () {
      if (it.overallState === "running" || it.overallState === "done") return;
      it.overallState = "pending";
      it.jobs.forEach(function (job) {
        if (job.state !== "done") {
          job.state = "pending"; job.taskId = null;
          job.progress = 0; job.errorMsg = ""; job.candidateIndex = 0;
        }
      });
      saveQueue(); renderQueue(); tick();
    };
  })(item));
  hdr.appendChild(nameEl);
  hdr.appendChild(statusChip);
  hdr.appendChild(sendBtn);

  var removeBtn = document.createElement("button");
  removeBtn.className = "queue-item-remove";
  removeBtn.textContent = "×";
  removeBtn.title = "Remove from queue";
  removeBtn.addEventListener("click", (function (it) {
    return function () {
      // If this item's folder's fix job is in flight and this is the last
      // item in the folder, the fix job is orphaned — release the lock.
      if (it.folderId && itemsInFolder(it.folderId).length <= 1) {
        var f = getFixJobFor(it.folderId);
        if (f && (f.state === "queued" || f.state === "running" || f.state === "sending")) fixerRunning = false;
      }
      queueItems = queueItems.filter(function (qi) { return qi.id !== it.id; });
      saveQueue(); renderQueue();
    };
  })(item));
  hdr.appendChild(removeBtn);
  card.appendChild(hdr);

  /* ── job rows ── */
  var jobsEl = document.createElement("div");
  jobsEl.className = "queue-jobs";

  item.jobs.forEach(function (job) {
    jobsEl.appendChild(renderJobRow(job, item));
  });

  card.appendChild(jobsEl);
  return card;
}

function renderJobRow(job, item) {
  var row = document.createElement("div");
  row.className = "queue-job";

  var slotEl = document.createElement("span");
  slotEl.className = "job-slot";
  slotEl.textContent = job.slot.toUpperCase();

  var nameEl = document.createElement("span");
  nameEl.className = "job-name";
  nameEl.textContent = job.fileName;
  nameEl.title = (job.candidates[job.candidateIndex] || {}).url || "";

  var stEl = document.createElement("span");
  stEl.className = "job-status " + job.state;
  stEl.textContent = job.state;

  row.appendChild(slotEl);
  row.appendChild(nameEl);
  row.appendChild(stEl);

  if (job.taskId) {
    var tidEl = document.createElement("span");
    tidEl.className = "job-taskid";
    tidEl.textContent = "#" + job.taskId;
    row.appendChild(tidEl);
  }

  if ((job.state === "queued" || job.state === "running") && job.progress > 0) {
    var progEl = document.createElement("span");
    progEl.className = "job-progress";
    progEl.textContent = job.progress + "%";
    row.appendChild(progEl);
  }

  if (job.state === "failed") {
    var retryBtn = document.createElement("button");
    retryBtn.className = "job-retry";
    retryBtn.textContent = "Retry";
    retryBtn.title = "Set this task back to pending and resend";
    retryBtn.addEventListener("click", (function (it, j) {
      return function () {
        j.state = "pending"; j.taskId = null;
        j.progress = 0; j.errorMsg = ""; j.candidateIndex = 0;
        if (it.overallState === "failed") it.overallState = "pending";
        saveQueue(); renderQueue(); tick();
      };
    })(item, job));
    row.appendChild(retryBtn);
  }

  if (job.errorMsg) {
    var errEl = document.createElement("span");
    errEl.className = "job-error";
    errEl.textContent = job.errorMsg;
    row.appendChild(errEl);
  }

  return row;
}



function updateStatusBar() {
  var total   = queueItems.length;
  var running = queueItems.filter(function (i) { return i.overallState === "running"; }).length;
  var done    = queueItems.filter(function (i) { return i.overallState === "done"; }).length;
  var failed  = queueItems.filter(function (i) { return i.overallState === "failed"; }).length;
  var pending = queueItems.filter(function (i) { return i.overallState === "pending"; }).length;

  var parts = [];
  if (pending) parts.push(pending + " pending");
  if (running) parts.push(running + " running");
  if (done)    parts.push(done + " done");
  if (failed)  parts.push(failed + " failed");
  if (fixerRunning) parts.push("fixer active");
  $("statusBar").textContent = total ? parts.join("  ·  ") : "Idle";
}
