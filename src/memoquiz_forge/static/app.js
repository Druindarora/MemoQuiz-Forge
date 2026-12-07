"use strict";

const $ = (id) => document.getElementById(id);
const token = document.querySelector('meta[name="forge-token"]').content;
const labels = {
  draft: "Brouillon",
  validated: "Validée",
  rejected: "Rejetée",
  basic: "Fondamental",
  intermediate: "Intermédiaire",
  advanced: "Avancé",
};
let questions = [];
let selectedId = null;
let dirty = false;
let busy = false;
let pendingFilters = {};
let noticeTimer;
let stateLoaded = false;

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function notify(message, error = false) {
  clearTimeout(noticeTimer);
  $("notice-text").textContent = message;
  $("notice").classList.toggle("error", error);
  $("notice").hidden = false;
  if (!error)
    noticeTimer = setTimeout(() => {
      $("notice").hidden = true;
    }, 8000);
}

async function request(path, payload) {
  const options =
    payload === undefined
      ? {}
      : {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Forge-Token": token,
          },
          body: JSON.stringify(payload),
        };
  let response;
  try {
    response = await fetch(path, options);
  } catch {
    throw new Error(
      "Serveur local inaccessible. Vérifiez que memoquiz-forge gui est toujours lancé, puis actualisez.",
    );
  }
  const data = await response.json();
  if (response.status === 404 && data.error === "Action introuvable.")
    throw new Error(
      "Cette action n’est pas disponible sur le serveur actuellement lancé. " +
      "Dans le terminal du serveur, arrêtez-le avec Ctrl+C, relancez memoquiz-forge gui, puis rechargez cette page.",
    );
  if (!response.ok) throw new Error(data.error || "L’opération a échoué.");
  return data;
}

async function perform(action, errorId) {
  if (busy) return;
  busy = true;
  document.body.classList.add("busy");
  if (errorId) $(errorId).hidden = true;
  try {
    await action();
  } catch (error) {
    if (errorId) {
      $(errorId).textContent = error.message;
      $(errorId).hidden = false;
    } else notify(error.message, true);
  } finally {
    busy = false;
    document.body.classList.remove("busy");
  }
}

function values(field) {
  return [...new Set(questions.map((q) => q[field]).filter(Boolean))].sort(
    (a, b) => a.localeCompare(b, "fr"),
  );
}

function updateOptions(id, options, placeholder) {
  const select = $(id);
  const previous = select.value;
  select.replaceChildren(
    new Option(placeholder, ""),
    ...options.map((value) => new Option(value, value)),
  );
  if (options.includes(previous)) select.value = previous;
}

async function loadState() {
  const state = await request("/api/state");
  questions = state.questions;
  stateLoaded = true;
  $("connection-status").textContent = state.database;
  $("connection-status").title = state.database;
  $("export-directory").textContent = state.export_directory;
  $("stat-total").textContent = questions.length;
  $("stat-draft").textContent = questions.filter(
    (q) => q.status === "draft",
  ).length;
  $("stat-validated").textContent = questions.filter(
    (q) => q.status === "validated",
  ).length;
  $("stat-rejected").textContent = questions.filter(
    (q) => q.status === "rejected",
  ).length;
  $("stat-ready").textContent = questions.filter(
    (q) => q.status === "validated" && !q.exported,
  ).length;
  updateOptions("filter-domain", values("domain"), "Tous les domaines");
  updateOptions("filter-concept", values("concept"), "Tous les concepts");
  for (const [id, field] of [
    ["domains", "domain"],
    ["concepts", "concept"],
  ]) {
    $(id).replaceChildren(
      ...values(field).map((value) => new Option(value, value)),
    );
  }
  renderList();
}

function metadataFilters() {
  return Object.fromEntries(
    ["domain", "concept", "level"]
      .map((key) => [key, $("filter-" + key).value])
      .filter(([, value]) => value),
  );
}

function matchingQuestions() {
  const term = $("search").value.trim().toLocaleLowerCase("fr");
  const filters = { ...metadataFilters(), status: $("filter-status").value };
  return questions.filter(
    (q) =>
      Object.entries(filters).every(
        ([key, value]) => !value || q[key] === value,
      ) &&
      (!$("filter-unexported").checked || !q.exported) &&
      (!term ||
        [q.question, q.answer, q.domain, q.concept, ...q.tags]
          .filter(Boolean)
          .join(" ")
          .toLocaleLowerCase("fr")
          .includes(term)),
  );
}

function badge(status) {
  return node("span", "badge " + status, labels[status] || status);
}

function renderList() {
  const list = $("question-list");
  const filtered = matchingQuestions();
  $("list-count").textContent = filtered.length;
  $("list-summary").textContent =
    `${filtered.length} affichée${filtered.length === 1 ? "" : "s"} / ${questions.length} au total`;
  const status = $("filter-status").value;
  const unexported = $("filter-unexported").checked;
  const view = unexported && status === "validated" ? "ready" : status || "all";
  const scoped = Boolean($("search").value.trim()) ||
    Object.keys(metadataFilters()).length > 0 || (unexported && view !== "ready");
  for (const stat of document.querySelectorAll("[data-view]"))
    stat.setAttribute("aria-pressed", String(!scoped && stat.dataset.view === view));
  list.replaceChildren();
  if (!filtered.length) {
    const empty = node("div", "empty-state");
    empty.append(
      node("span", "empty-icon", questions.length ? "⌕" : "◇"),
      node(
        "strong",
        "",
        questions.length
          ? "Aucun résultat pour ces filtres"
          : "Votre atelier commence ici",
      ),
      node(
        "span",
        "",
        questions.length
          ? "Ajustez les filtres pour retrouver vos questions."
          : "Ajoutez votre première question ou importez une série JSON.",
      ),
    );
    const button = node(
      "button",
      "button",
      questions.length ? "Réinitialiser les filtres" : "＋ Créer une question",
    );
    button.addEventListener(
      "click",
      questions.length ? resetFilters : newQuestion,
    );
    empty.append(button);
    list.append(empty);
    return;
  }
  for (const q of filtered) {
    const card = node(
      "button",
      "question-card" + (q.id === selectedId ? " selected" : ""),
    );
    card.type = "button";
    card.setAttribute("aria-pressed", String(q.id === selectedId));
    const meta = node("div", "card-meta");
    meta.append(
      node("span", "", "#" + q.id),
      node("span", "", "·"),
      node("span", "", q.domain || "Sans domaine"),
      badge(q.status),
    );
    const bottom = node("div", "card-bottom");
    bottom.append(
      node("span", "", q.concept || "Concept à définir"),
      node("span", "", "·"),
      node("span", "", labels[q.level] || "Niveau à définir"),
    );
    if (q.exported) bottom.append(node("span", "export-marker", "↗ Exportée"));
    card.append(meta, node("div", "card-title", q.question), bottom);
    card.addEventListener("click", () => {
      if (canLeaveEditor()) showQuestion(q);
    });
    list.append(card);
  }
}

function canLeaveEditor() {
  return (
    !dirty ||
    window.confirm(
      "Des modifications ne sont pas enregistrées. Les abandonner ?",
    )
  );
}

function formatDate(value) {
  return new Intl.DateTimeFormat("fr-FR", {
    dateStyle: "short",
    timeStyle: "short",
  }).format(new Date(value));
}

function showQuestion(q = null) {
  selectedId = q?.id ?? null;
  $("question-text").value = q?.question || "";
  $("answer-text").value = q?.answer || "";
  $("question-domain").value = q?.domain || "";
  $("question-concept").value = q?.concept || "";
  $("question-level").value = q?.level || "";
  // The existing edit operation preserves a level when none is supplied.
  $("question-level").options[0].disabled = Boolean(q?.level);
  $("question-tags").value = q?.tags.join(", ") || "";
  $("editor-kicker").textContent = q ? `QUESTION #${q.id}` : "CRÉATION";
  $("editor-title").textContent = q
    ? "Relire et affiner"
    : "Une nouvelle question";
  $("editor-badges").replaceChildren(badge(q?.status || "draft"));
  if (q?.exported)
    $("editor-badges").append(node("span", "badge exported", "↗ Exportée"));
  $("reject-question").hidden = !q || q.status === "rejected";
  $("delete-question").hidden = q?.status !== "rejected";
  $("cancel-edit").hidden = !q;
  $("validate-question").textContent =
    q?.status === "validated"
      ? "Enregistrer et vérifier ✓"
      : "Enregistrer et valider ✓";
  $("question-dates").textContent = q
    ? `Créée le ${formatDate(q.created_at)} · Modifiée le ${formatDate(q.updated_at)}` +
      (q.exported_at ? ` · Exportée le ${formatDate(q.exported_at)}` : "")
    : "";
  dirty = false;
  updateEditorState();
  renderList();
}

function newQuestion() {
  if (!canLeaveEditor()) return;
  showQuestion();
  $("question-text").focus();
}

function updateEditorState() {
  $("save-state").textContent = dirty
    ? "Modifications non enregistrées"
    : selectedId
      ? "Enregistrée"
      : "Nouveau brouillon";
  const missing = [
    ["question-text", "question"],
    ["answer-text", "réponse"],
    ["question-domain", "domaine"],
    ["question-concept", "concept"],
    ["question-level", "niveau"],
  ]
    .filter(([id]) => !$(id).value.trim())
    .map(([, label]) => label);
  $("completion").classList.toggle("complete", !missing.length);
  $("completion").textContent = missing.length
    ? `○ Pour valider : compléter ${missing.join(", ")}.`
    : "✓ Tous les champs nécessaires à la validation sont renseignés.";
}

function formPayload() {
  const payload = {
    question: $("question-text").value,
    answer: $("answer-text").value,
    domain: $("question-domain").value.trim(),
    concept: $("question-concept").value.trim(),
    tags: $("question-tags")
      .value.split(",")
      .map((tag) => tag.trim())
      .filter(Boolean),
  };
  if ($("question-level").value) payload.level = $("question-level").value;
  return payload;
}

async function saveQuestion(validate = false) {
  if (!$("question-form").reportValidity()) return;
  await perform(async () => {
    const wasNew = selectedId === null;
    let result = await request(
      wasNew ? "/api/questions" : `/api/questions/${selectedId}/edit`,
      formPayload(),
    );
    const conflict = result.has_question_conflict;
    showQuestion(result.question);
    let validationError = null;
    if (validate) {
      try {
        result = await request(`/api/questions/${selectedId}/validate`, {});
        showQuestion(result.question);
      } catch (error) {
        validationError = error;
      }
    }
    await loadState();
    // Keep the new question visible even if the previous list was filtered.
    if (wasNew && !matchingQuestions().some((q) => q.id === selectedId))
      resetFilters();
    if (validationError)
      notify(
        "Question enregistrée en conservant son statut. Validation refusée : " +
          validationError.message +
          (conflict ? " Une question de même texte existe déjà." : ""),
        true,
      );
    else
      notify(
        (validate
          ? "Question enregistrée et validée."
          : "Question enregistrée.") +
          (conflict
            ? " Attention : une question de même texte avec une autre réponse existe déjà."
            : ""),
      );
  });
}

function resetFilters() {
  for (const key of ["domain", "concept", "level", "status"])
    $("filter-" + key).value = "";
  $("filter-unexported").checked = false;
  $("search").value = "";
  renderList();
}

function openDialog(id) {
  if (!stateLoaded) {
    notify(
      "La base n’est pas encore accessible. Cliquez sur Actualiser.",
      true,
    );
    return;
  }
  $(id).showModal();
}

function scopeText(filters) {
  const description = Object.entries(filters)
    .map(
      ([key, value]) =>
        `${{ domain: "Domaine", concept: "Concept", level: "Niveau" }[key]} : ${labels[value] || value}`,
    )
    .join(" · ");
  return description || "Tous les domaines, concepts et niveaux";
}

$("question-form").addEventListener("input", () => {
  dirty = true;
  updateEditorState();
});
$("question-form").addEventListener("submit", (event) => {
  event.preventDefault();
  saveQuestion();
});
$("validate-question").addEventListener("click", () => saveQuestion(true));
$("new-question").addEventListener("click", newQuestion);
$("cancel-edit").addEventListener("click", () => {
  if (canLeaveEditor())
    showQuestion(questions.find((q) => q.id === selectedId));
});
$("reject-question").addEventListener("click", () => {
  if (dirty) {
    notify(
      "Enregistrez ou annulez vos modifications avant de rejeter la question.",
      true,
    );
    return;
  }
  perform(async () => {
    const result = await request(`/api/questions/${selectedId}/reject`, {});
    showQuestion(result.question);
    await loadState();
    notify("Question rejetée. Son contenu reste conservé dans la banque.");
  });
});
$("delete-question").addEventListener("click", () => {
  const id = selectedId;
  if (!id || !window.confirm(
    `Supprimer définitivement la question #${id} de la banque ? Son contenu sera effacé.`,
  )) return;
  perform(async () => {
    await request(`/api/questions/${id}/delete`, {});
    dirty = false;
    await loadState();
    showQuestion(matchingQuestions()[0]);
    notify(`Question #${id} supprimée définitivement.`);
  });
});
$("refresh").addEventListener("click", () => {
  if (!canLeaveEditor()) return;
  perform(async () => {
    await loadState();
    showQuestion(questions.find((q) => q.id === selectedId));
    notify("Banque de questions actualisée.");
  });
});
$("reset-filters").addEventListener("click", resetFilters);
$("search").addEventListener("input", renderList);
for (const key of ["domain", "concept", "level", "status", "unexported"])
  $("filter-" + key).addEventListener("change", renderList);
for (const stat of document.querySelectorAll("[data-view]"))
  stat.addEventListener("click", () => {
    resetFilters();
    const view = stat.dataset.view;
    if (view === "ready") {
      $("filter-status").value = "validated";
      $("filter-unexported").checked = true;
    } else if (view !== "all") $("filter-status").value = view;
    renderList();
  });

for (const button of document.querySelectorAll("[data-close]"))
  button.addEventListener("click", () => button.closest("dialog").close());
$("help-open").addEventListener("click", () => $("help-dialog").showModal());
$("notice-close").addEventListener("click", () => {
  $("notice").hidden = true;
});
$("import-open").addEventListener("click", () => {
  $("import-error").hidden = true;
  openDialog("import-dialog");
});
$("import-file").addEventListener("change", async (event) => {
  const file = event.target.files[0];
  if (!file) return;
  try {
    if (file.size > 7 * 1024 * 1024)
      throw new Error("Choisissez un fichier de moins de 7 Mo.");
    $("import-json").value = await file.text();
    $("import-error").hidden = true;
  } catch (error) {
    $("import-error").textContent = error.message;
    $("import-error").hidden = false;
  }
});
$("import-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (!canLeaveEditor()) return;
  perform(async () => {
    let payload;
    try {
      payload = JSON.parse($("import-json").value);
    } catch {
      throw new Error(
        "Le JSON n’est pas valide. Vérifiez les guillemets, virgules et crochets.",
      );
    }
    const result = await request("/api/import", {
      questions: payload,
      status: $("import-validated").checked ? "validated" : "draft",
    });
    await loadState();
    resetFilters();
    showQuestion(questions.find((q) => q.id === selectedId) || questions[0]);
    $("import-dialog").close();
    $("import-form").reset();
    notify(
      `${result.imported} question(s) importée(s) · ${result.skipped_duplicates} doublon(s) ignoré(s) · ${result.question_conflicts} conflit(s) de réponse.`,
    );
  }, "import-error");
});

$("export-open").addEventListener("click", () => {
  pendingFilters = metadataFilters();
  const available = questions.filter(
    (q) =>
      q.status === "validated" &&
      !q.exported &&
      Object.entries(pendingFilters).every(([key, value]) => q[key] === value),
  ).length;
  $("export-scope").textContent =
    `${scopeText(pendingFilters)}\n${available} question(s) disponible(s). La recherche, le statut et le filtre d’export de la bibliothèque ne limitent pas cet export.`;
  $("export-result").hidden = true;
  $("export-error").hidden = true;
  $("export-submit").disabled = available === 0;
  $("export-force").checked = false;
  openDialog("export-dialog");
});
$("export-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (dirty) {
    $("export-error").textContent =
      "Enregistrez ou annulez les modifications de la question avant d’exporter.";
    $("export-error").hidden = false;
    return;
  }
  perform(async () => {
    const result = await request("/api/export", {
      ...pendingFilters,
      filename: $("export-filename").value,
      count: Number($("export-count").value),
      force: $("export-force").checked,
    });
    $("export-result").replaceChildren(
      node(
        "div",
        "",
        result.exported
          ? `${result.exported} question(s) exportée(s).\nFichier enregistré : ${result.path}`
          : "Aucune question disponible pour cet export.",
      ),
    );
    if (result.download) {
      const link = node("a", "", "↓ Télécharger le JSON MemoQuiz");
      link.href = result.download;
      link.download = $("export-filename").value;
      $("export-result").append(link);
    }
    $("export-result").hidden = false;
    $("export-submit").disabled = true;
    await loadState();
    showQuestion(questions.find((q) => q.id === selectedId));
  }, "export-error");
});
$("bulk-open").addEventListener("click", () => {
  pendingFilters = metadataFilters();
  const count = questions.filter(
    (q) =>
      q.status === "draft" &&
      Object.entries(pendingFilters).every(([key, value]) => q[key] === value),
  ).length;
  $("bulk-scope").textContent =
    `${scopeText(pendingFilters)}\n${count} brouillon(s) à examiner.`;
  $("bulk-result").hidden = true;
  $("bulk-error").hidden = true;
  $("bulk-submit").disabled = count === 0;
  openDialog("bulk-dialog");
});
$("bulk-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (dirty) {
    $("bulk-error").textContent =
      "Enregistrez ou annulez les modifications en cours avant de valider le lot.";
    $("bulk-error").hidden = false;
    return;
  }
  perform(async () => {
    const result = await request("/api/validate-all", pendingFilters);
    $("bulk-result").textContent =
      `${result.validated} question(s) validée(s) · ${result.incomplete.length} incomplète(s).` +
      result.incomplete.map((q) => `\n#${q.id} — ${q.problem}`).join("");
    $("bulk-result").hidden = false;
    $("bulk-submit").disabled = true;
    await loadState();
    showQuestion(questions.find((q) => q.id === selectedId));
  }, "bulk-error");
});

window.addEventListener("beforeunload", (event) => {
  if (dirty) {
    event.preventDefault();
    event.returnValue = "";
  }
});
perform(async () => {
  await loadState();
  showQuestion(questions[0]);
}).then(() => {
  if (!stateLoaded)
    $("connection-status").textContent =
      "Connexion interrompue · relancez le serveur puis actualisez";
});
