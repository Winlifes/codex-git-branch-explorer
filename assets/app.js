"use strict";
const $ = (id) => document.getElementById(id);
const state = {branches: [], tags: [], repository: null, branch: null, kind: "all",
  commits: [], offset: 0, snapshot: null, hasMore: false, detail: null,
  historyVersion: 0, detailVersion: 0, patchVersion: 0, branchesVersion: 0,
  filters: {query: "", author: "", first_parent: false}};
const controllers = new Map();
const nativeHost = window.GitHost;
let selectedRepository = "";
let repositoryChoices = null;
let folderStorage;
try { folderStorage = localStorage; } catch {}
const branchExpansion = new GitBranchTree.Expansion(folderStorage);
const historyScope = new GitHistoryScope.Selection(folderStorage);
let historySelectionDraft = new Set();
let branchRows = [], branchFocusId = "";
try { $("theme").value = localStorage.getItem("git-explorer-theme") || "auto"; } catch {}
function setTheme() {
  const theme = $("theme").value;
  const automatic = nativeHost?.context.theme || (matchMedia("(prefers-color-scheme:dark)").matches ? "dark" : "light");
  document.documentElement.dataset.theme = theme === "auto" ? automatic : theme;
  document.documentElement.toggleAttribute("data-host-theme", Boolean(nativeHost && theme === "auto"));
  const variables = nativeHost?.context.styles?.variables || {};
  for (const [key, value] of Object.entries(variables)) {
    if (/^--[a-z0-9-]+$/.test(key) && typeof value === "string") document.documentElement.style.setProperty(key, value);
  }
  try { localStorage.setItem("git-explorer-theme", theme); } catch {}
  window.GitUI.sync($("theme"));
}
document.addEventListener("git-host-context", setTheme);
$("theme").addEventListener("change", setTheme);
matchMedia("(prefers-color-scheme:dark)").addEventListener("change", setTheme);
setTheme();
function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) GitI18n.text(node, () => text);
  return node;
}
function empty(target, title, subtitle, compact = false) {
  const node = el("div", "empty" + (compact ? " compact" : ""));
  node.append(el("strong", "", () => title));
  if (subtitle) node.append(el("span", "", () => subtitle));
  target.replaceChildren(node);
}
function date(value, full = false) {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  return new Intl.DateTimeFormat(GitI18n.locale, full ?
    {year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23"} :
    {month: "2-digit", day: "2-digit"}).format(d);
}
function exactDate(value) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value || "";
  return new Intl.DateTimeFormat(GitI18n.locale, {year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZoneName: "short"}).format(d);
}
function error(err) {
  if (err.name === "AbortError") return;
  GitI18n.text($("error"), () => err.message);
  $("error").hidden = false;
}
function clearError() { $("error").hidden = true; }
async function api(route, params = {}, channel = route, method = "GET") {
  controllers.get(channel)?.abort();
  const controller = new AbortController();
  controllers.set(channel, controller);
  try {
    if (nativeHost) {
      const args = {...params};
      if (selectedRepository) args.repo = selectedRepository;
      return await nativeHost.query(route, args, controller.signal);
    }
    const options = {signal: controller.signal, cache: "no-store", method};
    let url = "./api/" + route;
    if (route === "commits") {
      options.method = "POST";
      options.headers = {"Content-Type": "application/json"};
      options.body = JSON.stringify(params);
    } else {
      url += "?" + new URLSearchParams(params);
    }
    const response = await fetch(url, options);
    const body = await response.json();
    GitI18n.hydrate(body, body._gitMessages);
    if (!response.ok) throw GitI18n.error(() => body.error || GitI18n.t("查询失败。"));
    return body;
  } catch (err) {
    if (err instanceof TypeError) throw GitI18n.error(() => GitI18n.t("本地浏览会话已断开，请在 Codex 中重新打开 Git 分支浏览器。"));
    throw err;
  } finally {
    if (controllers.get(channel) === controller) controllers.delete(channel);
  }
}
function closeBranches() {
  document.body.classList.remove("branches-open");
  $("scrim").hidden = true;
  $("toggle-branches").setAttribute("aria-expanded", "false");
  // Off-canvas controls must not remain keyboard-focusable.
  $("sidebar").inert = matchMedia("(max-width:760px)").matches;
}
function renderBranches() {
  const target = $("branches");
  GitI18n.text($("branch-count"), () => state.branches.filter(branch => !branch.detached).length);
  const hadFocus = target.contains(document.activeElement), scrollTop = target.scrollTop;
  const previousId = hadFocus ? document.activeElement.dataset.treeId : branchFocusId;
  target.replaceChildren();
  const q = $("branch-search").value.trim().toLocaleLowerCase();
  branchExpansion.use(selectedRepository, state.branch);
  branchExpansion.filter(q);
  const tree = GitBranchTree.build([...state.branches, ...state.tags], q, state.kind);
  branchRows = [];
  function render(nodes, container, depth = 0, parentId = "") {
    nodes.forEach((node, index) => {
      const folder = node.type === "folder", b = node.branch;
      const item = el(folder ? "div" : "button", folder ? "branch-folder" + (node.root ? " branch-root" : "") :
        "branch" + (state.branch?.ref === b.ref ? " selected" : ""));
      item.setAttribute("role", "treeitem");
      item.setAttribute("aria-level", String(depth + 1));
      item.setAttribute("aria-posinset", String(index + 1));
      item.setAttribute("aria-setsize", String(nodes.length));
      item.dataset.treeId = node.id;
      item.style.setProperty("--tree-indent", Math.min(depth, 6) * 12 + "px");
      item.tabIndex = -1;
      const entry = {item, node, parentId};
      branchRows.push(entry);
      item.addEventListener("focus", () => setBranchFocus(entry, false));
      container.append(item);
      if (folder) {
        const open = branchExpansion.expanded(node);
        const name = () => node.root ? GitI18n.t(node.group === "tags" ? "标签" : node.group === "local" ? "本地分支" : "远程分支") : node.name;
        item.setAttribute("aria-expanded", String(open));
        GitI18n.attr(item, "aria-label", () => GitI18n.t(node.group === "tags" ? "{name}，{count} 个标签" : "{name}，{count} 个分支", {name: name(), count: node.count}) +
          (node.current ? GitI18n.t("，包含当前分支") : ""));
        const row = el("div", "branch-folder-row");
        GitI18n.attr(row, "title", () => node.root ? name() : node.path);
        row.append(window.GitUI.icon("chevron", "ui-icon branch-folder-chevron"), window.GitUI.icon("folder"),
          el("span", "branch-folder-name", name));
        if (node.current && !node.root) {
          const marker = el("span", "branch-folder-current");
          marker.setAttribute("aria-hidden", "true");
          GitI18n.attr(marker, "title", () => GitI18n.t("包含当前分支"));
          row.append(marker);
        }
        row.append(el("span", "branch-folder-count", () => node.count.toLocaleString(GitI18n.locale)));
        item.append(row);
        row.addEventListener("click", () => {
          setBranchFocus(entry);
          branchExpansion.set(node, !open); renderBranches();
        });
        if (open) {
          const children = el("div", "branch-children");
          children.setAttribute("role", "group"); item.append(children);
          render(node.children, children, depth + 1, node.id);
        }
      } else {
        item.type = "button";
        item.setAttribute("aria-selected", String(state.branch?.ref === b.ref));
        if (b.current) item.setAttribute("aria-current", "true");
        GitI18n.attr(item, "title", () => (b.detached ? GitI18n.t("游离 HEAD") : b.name) + (b.subject ? "\n" + GitI18n.format(b.subject) : ""));
        GitI18n.attr(item, "aria-label", () => (b.detached ? GitI18n.t("游离 HEAD") : b.name) +
          (b.current ? GitI18n.t(" · 当前工作区") : ""));
        const top = el("span", "branch-top"), branchIcon = el("span", "branch-icon");
        branchIcon.append(window.GitUI.icon(b.detached ? "detached" : "branch"));
        if (b.tag) branchIcon.replaceChildren(window.GitUI.icon("tag"));
        top.append(branchIcon, el("span", "branch-name", () => b.detached ? GitI18n.t("游离 HEAD") : node.name));
        if (b.current) top.append(el("span", "badge current", () => GitI18n.t("当前")));
        item.append(top);
        const tracking = () => b.tracking.replace("[ahead ", GitI18n.t("领先 ")).replace(", behind ", GitI18n.t(" · 落后 ")).replace("[behind ", GitI18n.t("落后 ")).replace("[gone]", GitI18n.t("上游已删除")).replace("]", "");
        item.append(el("span", "branch-meta", () => [date(b.date), b.sha?.slice(0, 7), tracking()].filter(Boolean).join(" · ") || GitI18n.t("尚无提交")));
        item.addEventListener("click", () => { setBranchFocus(entry); selectBranch(b, {reload: false}); });
      }
    });
  }
  render(tree, target);
  const focus = branchRows.find(row => row.node.id === previousId) ||
    branchRows.find(row => row.node.branch?.ref === state.branch?.ref) || branchRows[0];
  if (focus) {
    setBranchFocus(focus, false);
    if (hadFocus) {
      if ($("sidebar").inert) $("toggle-branches").focus();
      else focus.item.focus({preventScroll: true});
    }
  }
  target.scrollTop = scrollTop;
  if (!tree.length) empty(target, () => GitI18n.t("没有匹配的分支"), () => GitI18n.t("试试其他名称或分支类型"), true);
}
function setBranchFocus(entry, focus = true) {
  branchFocusId = entry.node.id;
  for (const row of branchRows) row.item.tabIndex = row === entry ? 0 : -1;
  if (focus) entry.item.focus({preventScroll: true});
}
$("branches").addEventListener("keydown", event => {
  if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const item = event.target.closest('[role="treeitem"]');
  const index = branchRows.findIndex(row => row.item === item), row = branchRows[index];
  if (!row) return;
  const folder = row.node.type === "folder", open = folder && branchExpansion.expanded(row.node);
  let destination;
  const toggle = expanded => { branchExpansion.set(row.node, expanded); renderBranches(); };
  switch (event.key) {
    case "ArrowDown": destination = branchRows[Math.min(index + 1, branchRows.length - 1)]; break;
    case "ArrowUp": destination = branchRows[Math.max(index - 1, 0)]; break;
    case "Home": destination = branchRows[0]; break;
    case "End": destination = branchRows[branchRows.length - 1]; break;
    case "ArrowRight":
      if (folder && !open) toggle(true);
      else if (folder) destination = branchRows[index + 1];
      break;
    case "ArrowLeft":
      if (open) toggle(false);
      else destination = branchRows.find(candidate => candidate.node.id === row.parentId);
      break;
    case "Enter": case " ":
      if (folder) toggle(!open); else item.click();
      break;
    default: return;
  }
  event.preventDefault();
  if (destination) {
    setBranchFocus(destination);
    const visibleRow = destination.node.type === "folder" ? destination.item.firstElementChild : destination.item;
    visibleRow.scrollIntoView({block: "nearest"});
  }
});
async function refresh(initialData = null, {resolveWorkspace = false} = {}) {
  const version = ++state.branchesVersion;
  $("refresh").disabled = true;
  clearError();
  try {
    const manualPath = repositoryChoices?.context?.manual_path;
    const data = initialData || await (resolveWorkspace
      ? nativeHost.query("branches", manualPath ? {repo: manualPath} : {})
      : api("branches"));
    if (version !== state.branchesVersion) return;
    // A former worktree may now be a parent folder. Refresh must never
    // silently redirect the user's operation target to a child repository.
    if (!initialData && !resolveWorkspace && selectedRepository && data.repository?.path !== selectedRepository) {
      throw GitI18n.error(() => GitI18n.t("仓库位置已变化，请重新选择仓库。"));
    }
    if (data.needs_repository) {
      repositoryChoices = data;
      showRepositoryPicker(data);
      return;
    }
    if (resolveWorkspace || (initialData && manualPath &&
        !repositoryChoices.repositories.some(repo => repo.path === data.repository.path))) repositoryChoices = null;
    const changedRepository = selectedRepository !== data.repository.path;
    if (changedRepository) {
      for (const controller of controllers.values()) controller.abort();
      state.branch = null;
      branchFocusId = "";
    }
    state.repository = data.repository;
    selectedRepository = data.repository.path;
    $("repo-input").value = selectedRepository;
    $("repo-picker").hidden = true;
    document.body.classList.remove("picking-repository");
    state.branches = data.branches;
    state.tags = data.tags || [];
    const repo = data.repository;
    if (repo.detached) state.branches.unshift({ref: repo.head, sha: repo.head, name: "HEAD",
      remote: false, current: true, detached: true, tracking: "", date: "", subject: ""});
    historyScope.use(repo.path, state.branches, state.tags);
    GitI18n.text($("repo-name"), () => repo.name);
    GitI18n.text(document.querySelector("title"), () => repo.name + GitI18n.t(" · Git 分支"));
    GitI18n.text($("repo-path"), () => repo.path);
    GitI18n.attr($("repo-path"), "title", () => repo.path);
    const notes = [];
    if (repo.shallow) notes.push("这是浅克隆：仅展示本地已下载的历史。");
    if (repo.bare) notes.push("当前打开的是裸仓库。");
    GitI18n.text($("notice"), () => notes.map(key => GitI18n.t(key)).join(" "));
    $("notice").hidden = !notes.length;
    const selected = (!changedRepository && [...state.branches, ...state.tags].find(b => b.ref === state.branch?.ref)) ||
      state.branches.find(b => b.current) || state.branches[0];
    branchExpansion.use(repo.path, selected);
    if (selected) selectBranch(selected, {reveal: !changedRepository && state.branch?.ref !== selected.ref});
    else {
      closeDetail();
      state.branch = null;
      renderBranches();
      state.historyVersion++;
      controllers.get("commits")?.abort();
      $("load-more").hidden = true;
      GitI18n.text($("branch-title"), () => GitI18n.t("尚无分支"));
      GitI18n.text($("history-status"), () => GitI18n.t("0 条提交"));
      empty($("commits"), () => GitI18n.t("仓库还没有提交"), () => GitI18n.t("创建首个提交后点击刷新。"));
    }
    document.dispatchEvent(new CustomEvent("git-repository-loaded"));
  } catch (err) { error(err); }
  finally { if (version === state.branchesVersion) $("refresh").disabled = false; }
}
function updateHistoryScope() {
  $("history-scope").value = historyScope.mode;
  GitUI.sync($("history-scope"));
  GitI18n.text($("branch-title"), () => historyScope.mode === "all" ? GitI18n.t("全部分支") :
    GitI18n.t("所选分支 · {count}", {count: historyScope.refs.length}));
  const current = state.branches.find(branch => branch.current);
  GitI18n.text($("branch-description"), () => GitI18n.t("当前工作区：{name}", {name: current?.name || GitI18n.t("尚无分支")}) +
    (state.branch ? GitI18n.t(" · 操作目标：{name}", {name: state.branch.name}) : ""));
  const selected = [...state.branches, ...state.tags].filter(branch => historyScope.refs.includes(branch.ref));
  GitI18n.text($("history-scope-summary"), () => historyScope.mode === "all" ?
    GitI18n.t("本地及远程跟踪分支") : GitI18n.t("已选 {count} 个", {count: selected.length}));
  GitI18n.attr($("history-scope-summary"), "title", () => selected.map(branch => branch.name).join(", "));
}
function focusBranchTip() {
  $("history-focus-note").hidden = true;
  const sha = state.branch?.sha;
  for (const row of $("commits").children) row.classList.toggle("focused-tip", row.dataset.sha === sha);
  const row = [...$("commits").children].find(row => row.dataset.sha === sha);
  if (row) { row.scrollIntoView({block: "center"}); selectCommit(sha); }
  else if (sha) {
    GitI18n.text($("history-focus-note"), () => GitI18n.t("该分支节点尚未显示。可继续加载，或通过「选择分支」调整日志范围。"));
    $("history-focus-note").hidden = false;
  }
}
function selectBranch(branch, {reveal = true, reload = true} = {}) {
  state.branch = branch;
  if (reveal) branchExpansion.reveal(branch);
  closeBranches();
  closeDetail();
  renderBranches();
  updateHistoryScope();
  if (reload) loadHistory(); else focusBranchTip();
  window.GitOperations?.updateBranchActions();
}
function applyLogContext(catalog) {
  const repo = catalog.repository;
  const headChanged = state.repository?.head !== repo.head || state.repository?.current_ref !== repo.current_ref;
  const target = state.branch?.ref;
  state.repository = repo;
  state.branches = [...catalog.branches]; state.tags = [...(catalog.tags || [])];
  if (repo.detached) state.branches.unshift({ref: repo.head, sha: repo.head, name: "HEAD",
    remote: false, current: true, detached: true, tracking: "", date: "", subject: ""});
  state.branch = [...state.branches, ...state.tags].find(branch => branch.ref === target) ||
    state.branches.find(branch => branch.current) || state.branches[0] || null;
  historyScope.use(repo.path, state.branches, state.tags);
  state.historyHead = repo.head;
  state.historyBranches = [...state.branches]; state.historyTags = [...state.tags];
  renderBranches(); updateHistoryScope();
  window.GitOperations?.updateBranchActions();
  if (headChanged) document.dispatchEvent(new CustomEvent("git-repository-loaded"));
}
async function loadHistory(more = false) {
  if (!state.branch) return;
  const version = ++state.historyVersion;
  clearError();
  if (!more) {
    state.offset = 0; state.commits = []; state.snapshot = null; state.hasMore = false;
    $("load-more").hidden = true;
    closeDetail();
    empty($("commits"), () => GitI18n.t("正在读取提交…"));
    $("history-focus-note").hidden = true;
    state.historyHead = null; state.historyBranches = []; state.historyTags = [];
  }
  if (historyScope.mode === "selected" && !historyScope.refs.length) {
    controllers.get("commits")?.abort();
    GitI18n.text($("history-status"), () => GitI18n.t("0 条提交"));
    empty($("commits"), () => GitI18n.t("这个分支还没有提交"), () => GitI18n.t("创建首个提交后点击刷新。"));
    return;
  }
  $("load-more").disabled = true;
  GitI18n.text($("history-status"), () => GitI18n.t("正在读取…"));
  try {
    const data = await api("commits", {...historyScope.query(state.snapshot), offset: state.offset,
      limit: 50, ...state.filters});
    if (version !== state.historyVersion) return;
    if (!more) {
      if (data.log_context) applyLogContext(data.log_context);
      else {
        // Older query servers return commits without reference metadata.
        state.historyHead = state.repository?.head;
        state.historyBranches = [...state.branches]; state.historyTags = [...state.tags];
      }
    }
    state.snapshot = data.snapshot;
    state.offset = data.next_offset;
    state.hasMore = data.has_more;
    state.commits.push(...data.commits);
    renderCommits();
    if (data.commits.some(commit => commit.sha === state.branch?.sha)) $("history-focus-note").hidden = true;
    $("load-more").hidden = !state.hasMore;
    GitI18n.text($("history-status"), () => GitI18n.t("已显示 ") + state.commits.length + GitI18n.t(" 条") +
      (state.hasMore ? GitI18n.t(" · 可继续加载") : GitI18n.t(" · 已到末尾")));
    if (!more && state.commits.length && matchMedia("(min-width:1101px)").matches) selectCommit(state.commits[0].sha);
  } catch (err) {
    if (version === state.historyVersion && err.name !== "AbortError") {
      error(err);
      GitI18n.text($("history-status"), () => GitI18n.t("读取失败"));
      if (!more) empty($("commits"), () => GitI18n.t("暂时无法读取提交"), () => GitI18n.t("点击刷新重试。"));
    }
  } finally {
    if (version === state.historyVersion) $("load-more").disabled = false;
  }
}
function renderCommits() {
  const target = $("commits");
  target.replaceChildren();
  if (!state.commits.length) {
    empty(target, () => GitI18n.t("没有找到提交"), () => GitI18n.t("调整提交信息或作者筛选后再试。"));
    return;
  }
  const filtered = Boolean(state.filters.query || state.filters.author);
  const graph = GitCommitGraph.layout(state.commits.map(c => ({...c,
    parents: filtered ? [] : state.filters.first_parent ? c.parents.slice(0, 1) : c.parents})));
  document.querySelector(".history").style.setProperty("--graph-width", graph.width + "px");
  for (const [index, c] of state.commits.entries()) {
    const button = el("button", "commit" + (c.parents.length > 1 ? " merge" : "") +
      (state.historyHead === c.sha ? " current-head" : "") +
      (state.branch?.sha === c.sha ? " focused-tip" : "") +
      (state.detail?.sha === c.sha ? " selected" : ""));
    button.dataset.sha = c.sha;
    const timestamp = c.committed_date || c.date;
    const statsLabel = () => c.stats ? GitI18n.t("新增 {added} 行，删除 {deleted} 行", {added: c.stats.additions, deleted: c.stats.deletions}) +
      (c.stats.binary_files ? GitI18n.t("，另有 ") + c.stats.binary_files + GitI18n.t(" 个二进制文件") : "") : GitI18n.t("行数统计暂不可用");
    const references = GitHistoryScope.references(state.historyBranches || state.branches, state.historyTags || state.tags, c.sha);
    GitI18n.attr(button, "aria-label", () => c.subject + GitI18n.t("，") + c.author + GitI18n.t("，") + c.sha.slice(0, 7) +
      (references.length ? GitI18n.t("，分支：{names}", {names: references.map(branch => branch.name).join(", ")}) : "") +
      (state.historyHead === c.sha ? GitI18n.t("，当前工作区 HEAD") : "") +
      GitI18n.t("，提交于 ") + exactDate(timestamp) + GitI18n.t("，") + statsLabel());
    button.append(GitCommitGraph.render(graph.rows[index], graph.width));
    const title = el("span", "commit-title");
    const subject = el("span", "commit-subject", () => c.subject || GitI18n.t("（无提交标题）"));
    subject.title = c.subject;
    const labels = el("span", "commit-references");
    labels.title = references.map(branch => branch.name).join("\n");
    if (state.historyHead === c.sha) labels.append(el("span", "commit-ref head", "HEAD"));
    for (const branch of references) {
      const ref = el("span", "commit-ref" + (branch.current ? " current" : branch.remote ? " remote" : ""), () => branch.name);
      ref.title = branch.ref; labels.append(ref);
    }
    if (labels.children.length) title.append(labels);
    title.append(subject);
    const stats = el("span", "commit-stats");
    GitI18n.attr(stats, "title", () => statsLabel() + (c.stats ? GitI18n.t("；") + (c.parents.length ? GitI18n.t("相对第一父提交") : GitI18n.t("根提交，相对空目录")) +
      (c.stats.binary_files ? GitI18n.t("；二进制文件不计入行数") : "") : c.stats_error ? GitI18n.t("：") + GitI18n.format(c.stats_error) : ""));
    if (c.stats) {
      stats.append(el("span", "additions", () => "+" + c.stats.additions.toLocaleString(GitI18n.locale)),
        el("span", "deletions", () => "−" + c.stats.deletions.toLocaleString(GitI18n.locale)));
      if (c.stats.binary_files) stats.append(el("span", "binary-count", () => GitI18n.t("二进制 × ") + c.stats.binary_files));
    } else GitI18n.text(stats, () => GitI18n.t("统计暂不可用"));
    const when = el("time", "when", () => date(timestamp, true));
    when.dateTime = timestamp;
    GitI18n.attr(when, "title", () => GitI18n.t("提交时间（本地时区）：") + exactDate(timestamp));
    title.append(stats);
    button.append(title, el("span", "commit-author", () => c.author), when, el("code", "commit-hash", () => c.sha.slice(0, 7)));
    button.addEventListener("click", () => selectCommit(c.sha));
    target.append(button);
  }
}
function updateHistorySelectionCount() {
  GitI18n.text($("history-selected-count"), () => GitI18n.t("已选 {count} 个", {count: historySelectionDraft.size}));
  $("apply-history-branches").disabled = historySelectionDraft.size === 0;
}
function renderHistoryChoices() {
  const query = $("history-branch-search").value.trim().toLocaleLowerCase();
  const target = $("history-branches-list");
  target.replaceChildren();
  const choices = [...state.branches, ...state.tags].filter(branch => branch.sha &&
    (!query || branch.name.toLocaleLowerCase().includes(query) || branch.ref.toLocaleLowerCase().includes(query)))
    .sort((a, b) => Number(Boolean(a.tag)) - Number(Boolean(b.tag)) || Number(Boolean(a.remote)) - Number(Boolean(b.remote)) ||
      Number(Boolean(b.current)) - Number(Boolean(a.current)) || a.name.localeCompare(b.name));
  let group = "";
  for (const branch of choices) {
    const nextGroup = branch.tag ? "标签" : branch.remote ? "远程分支" : "本地分支";
    if (nextGroup !== group) { group = nextGroup; target.append(el("h3", "history-choice-group", () => GitI18n.t(nextGroup))); }
    const label = el("label", "history-branch-choice");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox"; checkbox.checked = historySelectionDraft.has(branch.ref);
    checkbox.value = branch.ref;
    GitI18n.attr(checkbox, "aria-label", () => branch.name + (branch.tag ? GitI18n.t(" · 标签") : ""));
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) historySelectionDraft.add(branch.ref); else historySelectionDraft.delete(branch.ref);
      updateHistorySelectionCount();
    });
    label.append(checkbox, GitUI.icon(branch.tag ? "tag" : "branch"), el("span", "history-choice-name", branch.name));
    label.title = branch.ref;
    if (branch.current) label.append(el("span", "badge current", () => GitI18n.t("当前")));
    target.append(label);
  }
  if (!choices.length) empty(target, () => GitI18n.t("没有匹配的分支或标签"), null, true);
  updateHistorySelectionCount();
}
function openHistoryChoices() {
  historySelectionDraft = new Set(historyScope.refs);
  $("history-branch-search").value = "";
  renderHistoryChoices();
  $("history-branches-dialog").showModal();
  $("history-branch-search").focus();
}
$("history-scope").addEventListener("change", () => {
  if (historyScope.configure($("history-scope").value)) { updateHistoryScope(); loadHistory(); }
  else { updateHistoryScope(); openHistoryChoices(); }
});
$("choose-history-branches").addEventListener("click", openHistoryChoices);
$("history-branch-search").addEventListener("input", renderHistoryChoices);
$("history-default-branches").addEventListener("click", () => {
  historySelectionDraft = new Set(GitHistoryScope.defaults(state.branches)); renderHistoryChoices();
});
$("history-clear-branches").addEventListener("click", () => { historySelectionDraft.clear(); renderHistoryChoices(); });
for (const id of ["close-history-branches", "cancel-history-branches"]) {
  $(id).addEventListener("click", () => $("history-branches-dialog").close());
}
$("apply-history-branches").addEventListener("click", () => {
  if (!historyScope.configure("selected", [...historySelectionDraft])) return;
  $("history-branches-dialog").close(); updateHistoryScope(); loadHistory();
});
$("history-branches-dialog").addEventListener("close", () => $("choose-history-branches").focus());
function closeDetail() {
  state.detailVersion++; state.patchVersion++;
  controllers.get("commit")?.abort(); controllers.get("patch")?.abort();
  state.detail = null;
  $("detail").hidden = true;
  $("resize-detail").hidden = true;
  document.body.classList.remove("has-detail");
  for (const row of $("commits").children) row.classList.remove("selected");
}
async function selectCommit(sha, parent = 0) {
  const version = ++state.detailVersion;
  state.patchVersion++;
  controllers.get("patch")?.abort();
  clearError();
  $("detail").hidden = false;
  $("resize-detail").hidden = false;
  document.body.classList.add("has-detail");
  $("file-section").hidden = true;
  $("patch-section").hidden = true;
  empty($("commit-detail"), () => GitI18n.t("正在读取提交详情…"));
  for (const row of $("commits").children) {
    row.classList.toggle("selected", row.dataset.sha === sha);
    if (row.matches("button")) row.tabIndex = row.dataset.sha === sha ? 0 : -1;
  }
  try {
    const c = await api("commit", {sha, parent});
    if (version !== state.detailVersion) return;
    state.detail = c;
    renderDetail(c);
    if (c.files.length) selectFile(c.files[0].path);
  } catch (err) {
    if (version === state.detailVersion && err.name !== "AbortError") {
      error(err);
      empty($("commit-detail"), () => GitI18n.t("无法读取提交"), () => GitI18n.t("请返回列表，刷新后重试。"));
    }
  }
}
function renderDetail(c) {
  const target = $("commit-detail");
  target.replaceChildren(el("h2", "detail-title", () => c.subject || GitI18n.t("（无提交标题）")));
  const shaRow = el("div", "sha-row");
  shaRow.append(el("code", "", () => c.sha));
  const copy = el("button", "button", () => GitI18n.t("复制"));
  copy.addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(c.sha); GitI18n.text(copy, () => GitI18n.t("已复制")); }
    catch { GitI18n.text(copy, () => GitI18n.t("请手动选中复制")); }
  });
  shaRow.append(copy); target.append(shaRow);
  const meta = el("div", "detail-meta");
  meta.append(el("div", "", () => c.author + " <" + c.email + ">"),
    el("div", "", () => GitI18n.t("编写于 ") + date(c.date, true)));
  if (c.date !== c.committed_date) meta.append(el("div", "", () => GitI18n.t("提交于 ") + date(c.committed_date, true)));
  target.append(meta);
  const messageBody = c.message.startsWith(c.subject) ? c.message.slice(c.subject.length).trim() : c.message;
  if (messageBody) target.append(el("p", "message", () => messageBody));
  if (c.parents.length > 1) {
    const label = el("label", "parent-picker", () => GitI18n.t("合并提交 · 对比父提交"));
    const select = el("select");
    GitI18n.attr(select, "aria-label", () => GitI18n.t("选择对比父提交"));
    c.parents.forEach((p, i) => {
      const option = el("option", "", () => GitI18n.t("父提交 ") + (i + 1) + " · " + p.slice(0, 12));
      option.value = i; option.selected = i === c.parent_index; select.append(option);
    });
    select.addEventListener("change", () => selectCommit(c.sha, Number(select.value)));
    label.append(select); target.append(label);
    window.GitUI.enhance(select);
  } else target.append(el("p", "detail-meta", () => c.parents.length ?
    GitI18n.t("对比父提交 ") + c.parents[0].slice(0, 12) : GitI18n.t("根提交 · 对比空目录")));
  window.GitOperations?.addRevertButton(target, c);
  $("file-section").hidden = false;
  GitI18n.text($("file-count"), () => c.files.length);
  GitFileTree.mount($("files"), c.files, {onOpen: file => selectFile(file.path),
    key: selectedRepository + ":commit", storage: folderStorage});
  if (!c.files.length) empty($("files"), () => GitI18n.t("没有文件改动"), () => GitI18n.t("此提交相对所选父提交没有差异。"), true);
}
async function selectFile(path) {
  const c = state.detail;
  if (!c) return;
  const version = ++state.patchVersion;
  $("patch-section").hidden = false;
  $("patch-notice").hidden = true;
  GitI18n.text($("patch-path"), () => path);
  GitI18n.text($("patch-stats"), () => "");
  GitI18n.text($("patch"), () => GitI18n.t("正在读取差异…"));
  for (const row of $("files").querySelectorAll("[data-path]")) row.classList.toggle("active", row.dataset.path === path);
  try {
    const data = await api("patch", {sha: c.sha, path, parent: c.parent_index});
    if (version !== state.patchVersion) return;
    let added = 0, deleted = 0;
    for (const line of data.patch.split("\n")) {
      if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ") ||
          line.startsWith("index ")) continue;
      if (line.startsWith("+")) added++;
      else if (line.startsWith("-")) deleted++;
    }
    GitDiffView.render($("patch"), data);
    window.GitWorkbench?.setDiff(path, data);
    GitI18n.text($("patch-stats"), () => "+" + added + "  −" + deleted);
    if (data.truncated) {
      GitI18n.text($("patch-notice"), () => GitI18n.t("差异较大，仅展示前 800 KB；增删行数仅统计已展示部分。"));
      $("patch-notice").hidden = false;
    } else if (!data.patch) GitI18n.text($("patch"), () => GitI18n.t("此文件没有可显示的文本差异。"));
  } catch (err) {
    if (version === state.patchVersion && err.name !== "AbortError") {
      GitI18n.text($("patch"), () => GitI18n.t("差异读取失败。")); error(err);
    }
  }
}
$("branch-search").addEventListener("input", renderBranches);
document.querySelectorAll("[data-kind]").forEach(button => button.addEventListener("click", () => {
  state.kind = button.dataset.kind;
  branchExpansion.use(selectedRepository, state.branch);
  if (state.kind !== "all") branchExpansion.set({id: GitBranchTree.folderId(state.kind)}, true);
  document.querySelectorAll("[data-kind]").forEach(b => {
    b.classList.toggle("active", b === button);
    b.setAttribute("aria-pressed", b === button ? "true" : "false");
  });
  renderBranches();
}));
// Use explicit button/keyboard handlers: MCP sandboxes may disable native forms.
function bindForm(form, button, action) {
  button.addEventListener("click", action);
  form.addEventListener("submit", event => { event.preventDefault(); action(); });
  form.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.isComposing && event.target.matches("input:not([type=checkbox])")) {
      event.preventDefault(); action();
    }
  });
}
function applyFilters() {
  state.filters = {query: $("commit-search").value.trim(), author: $("author-search").value.trim(),
    first_parent: $("first-parent").checked};
  loadHistory();
}
bindForm($("filters"), $("search-commits"), applyFilters);
$("first-parent").addEventListener("change", applyFilters);
$("clear-filters").addEventListener("click", () => {
  $("commit-search").value = ""; $("author-search").value = ""; $("first-parent").checked = false;
  state.filters = {query: "", author: "", first_parent: false}; loadHistory();
});
$("refresh").addEventListener("click", () => $("repo-picker").hidden ? refresh() : recheckRepositories());
$("load-more").addEventListener("click", () => loadHistory(true));
$("close-detail").addEventListener("click", () => {
  const sha = state.detail?.sha; closeDetail();
  const row = [...$("commits").children].find(c => c.dataset.sha === sha); row?.focus();
});
$("toggle-branches").addEventListener("click", () => {
  const open = !document.body.classList.contains("branches-open");
  document.body.classList.toggle("branches-open", open);
  $("scrim").hidden = !open;
  $("toggle-branches").setAttribute("aria-expanded", String(open));
  $("sidebar").inert = !open && matchMedia("(max-width:760px)").matches;
  if (open) $("branch-search").focus();
});
$("scrim").addEventListener("click", closeBranches);
document.addEventListener("keydown", event => {
  if (event.key !== "Escape") return;
  if (document.body.classList.contains("branches-open")) closeBranches(); else closeDetail();
});
matchMedia("(max-width:760px)").addEventListener("change", closeBranches);
$("stop").addEventListener("click", async () => {
  try {
    await api("stop", {}, "stop", "POST");
    for (const controller of controllers.values()) controller.abort();
    document.body.replaceChildren(el("div", "empty", () => GitI18n.t("浏览会话已停止。可在 Codex 中重新打开 Git 分支浏览器。")));
  } catch (err) { error(err); }
});
closeBranches();
function renderRepositoryContext(context) {
  const checks = $("repo-context-checks"), paths = $("repo-context-paths");
  checks.replaceChildren(); paths.replaceChildren();
  checks.hidden = !context;
  paths.hidden = !context?.paths?.length;
  $("recheck-context").hidden = !context && !state.repository;
  $("repo-manual-divider").hidden = !context;
  $("open-repo").classList.toggle("primary", !context);
  if (!context) {
    GitI18n.text($("repo-picker-title"), () => GitI18n.t("打开 Git 仓库"));
    return;
  }
  if (context.manual_path) {
    checks.hidden = true;
    GitI18n.text($("repo-picker-title"), () => GitI18n.t("选择仓库"));
    paths.append(el("span", "", () => GitI18n.t("检查目录")), el("code", "", () => context.manual_path));
    return;
  }
  const message = context.message_status, repository = context.repository_status;
  GitI18n.text($("repo-picker-title"), () => repository === "not_found" ? GitI18n.t("当前项目未检测到 Git 仓库") :
    repository === "unavailable" ? GitI18n.t("暂时无法检查 Git 仓库") :
    repository === "multiple" || repository === "partial" ? GitI18n.t("选择当前项目的 Git 仓库") :
    message === "sent" ? GitI18n.t("暂未识别当前项目目录") :
    message === "not_sent" ? GitI18n.t("请先发送一条消息") : GitI18n.t("先确认任务已发送消息"));
  function step(number, title, value, description, status) {
    const row = el("div", "context-step");
    row.dataset.status = status;
    const content = el("div", "context-step-content");
    content.append(el("strong", "", () => title), el("p", "", () => description));
    row.append(el("span", "context-step-number", () => String(number)), content,
      el("span", "context-step-value", () => value));
    checks.append(row);
  }
  step(1, () => GitI18n.t("任务消息"), () => message === "sent" ? GitI18n.t("已发送") : message === "not_sent" ? GitI18n.t("尚未发送") : GitI18n.t("待确认"),
    () => message === "sent" ? GitI18n.t("已检测到当前任务的用户消息。") :
    context.paths?.length ? GitI18n.t("已取得当前任务的项目目录。") :
    message === "not_sent" ? GitI18n.t("请先发送一条消息，再关闭并重新打开「Git 分支」。") :
    GitI18n.t("若还没发过消息，请先发送；若已经发送，请关闭并重新打开「Git 分支」。"),
    message === "sent" ? "done" : "pending");
  step(2, () => GitI18n.t("项目 Git 仓库"), () => repository === "not_found" ? GitI18n.t("未检测到") :
    repository === "unavailable" ? GitI18n.t("检查失败") : repository === "partial" ? GitI18n.t("部分已检查") :
    repository === "multiple" ? GitI18n.t("已找到多个") : GitI18n.t("待检查"),
    () => repository === "not_found" ? GitI18n.t("已检查下方目录，未检测到 Git 仓库。") :
    repository === "unavailable" ? context.error || GitI18n.t("暂时无法读取项目，请重新检查或手动选择仓库。") :
    repository === "partial" ? context.error || GitI18n.t("检查范围有限。可以手动打开其他仓库。") :
    repository === "multiple" ? GitI18n.t("从下方列表选择要查看的仓库。") : GitI18n.t("取得当前项目目录后，会自动检查 Git 仓库。"),
    repository === "multiple" ? "done" : repository === "pending" ? "pending" : "problem");
  if (context.paths?.length) {
    paths.append(el("span", "", () => GitI18n.t("检查目录")));
    for (const path of context.paths) paths.append(el("code", "", () => path));
  }
}
function focusRepositoryPicker() {
  const target = $("repo-candidates").firstElementChild ||
    ($("recheck-context").hidden ? $("repo-input") : $("recheck-context"));
  target.focus();
}
function showRepositoryPicker(data = repositoryChoices) {
  renderRepositoryContext(data?.context);
  GitI18n.text($("repo-picker-message"), () => data?.reason || GitI18n.t("输入 Git 仓库或其父目录的完整路径。"));
  const candidates = $("repo-candidates");
  candidates.replaceChildren();
  for (const repo of data?.repositories || []) {
    const button = el("button", "button", () => repo.name);
    button.type = "button";
    GitI18n.attr(button, "title", () => repo.path);
    button.append(el("span", "muted", () => repo.path));
    button.addEventListener("click", () => openRepository(repo.path));
    candidates.append(button);
  }
  candidates.hidden = !candidates.children.length;
  if (!state.repository) {
    GitI18n.text($("repo-name"), () => GitI18n.t("选择仓库"));
    $("repo-input").value = data?.suggested_path || "";
  }
  if (data?.context?.manual_path) $("repo-input").value = data.context.manual_path;
  closeBranches();
  document.body.classList.add("picking-repository");
  $("repo-picker").hidden = false;
  $("cancel-repo").hidden = !state.repository;
  window.GitGithub?.context(data);
  focusRepositoryPicker();
}
function repositoryPickerBusy(busy) {
  for (const id of ["open-repo", "choose-repo", "recheck-context", "cancel-repo"]) $(id).disabled = busy;
  for (const button of $("repo-candidates").children) button.disabled = busy;
}
async function recheckRepositories() {
  repositoryPickerBusy(true);
  try { await refresh(null, {resolveWorkspace: true}); }
  finally {
    repositoryPickerBusy(false);
    if ($("repo-picker").hidden) $("choose-repo").focus(); else focusRepositoryPicker();
  }
}
$("recheck-context").addEventListener("click", recheckRepositories);
$("choose-repo").addEventListener("click", () => showRepositoryPicker());
$("cancel-repo").addEventListener("click", () => {
  $("repo-picker").hidden = true;
  document.body.classList.remove("picking-repository");
  clearError(); $("choose-repo").focus();
});
async function openRepository(path) {
  if (!path || $("open-repo").disabled) return;
  repositoryPickerBusy(true);
  $("refresh").disabled = true;
  clearError();
  try {
    const data = await nativeHost.query("branches", {repo: path});
    await refresh(data);
  } catch (err) { error(err); }
  finally {
    repositoryPickerBusy(false);
    $("refresh").disabled = false;
    if ($("repo-picker").hidden) $("choose-repo").focus();
  }
}
bindForm($("repo-picker"), $("open-repo"), () => openRepository($("repo-input").value.trim()));
async function initialize() {
  if (!nativeHost) { await refresh(); return; }
  $("stop").hidden = true;
  $("choose-repo").hidden = false;
  // Native mode follows Codex's theme by default, independent of browser preferences.
  $("theme").value = "auto";
  try {
    await nativeHost.ready;
    setTheme();
    const data = nativeHost.unpack(await nativeHost.initial);
    await refresh(data);
  } catch (err) { error(err); showRepositoryPicker(); }
}
initialize();
