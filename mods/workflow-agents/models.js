import { div } from "gpui-kit";
import { Input, InputState, h_flex, v_flex } from "gpui-base";
import { hiding } from "./names.js";
import { profileName, shownId, select, small } from "./team.js";

function apply(state, snapshot) {
  if (snapshot.version !== state.data.models_version) state.modelsChanged = true;
  state.data.profiles = snapshot.profiles;
  state.data.models_version = snapshot.version;
}

export function watchModels(state, cx, chain) {
  if (!state?.editing || !state.data?.models_version || state.modelBusy || state.loading || state.writing || state.modelWatch) return;
  const { scope, seq, data } = state;
  const epoch = state.modelEpoch;
  const current = () => state.data === data && state.scope === scope && state.seq === seq && state.modelEpoch === epoch;
  state.modelWatch = true;
  cx.spawn(async cx => {
    try {
      const d = await chain(["team", "models", "--cwd", state.project, "--scope", scope]);
      if (current() && data.models_version !== d.version) apply(state, d);
    } catch (e) {
      if (current()) {
        state.modelsChanged = true;
        state.modelError = e.message;
      }
    } finally {
      state.modelWatch = false;
      cx.notify();
    }
  });
}

function read(state, chain, cx, action = "models", id = "") {
  if (state.modelBusy || state.loading || state.writing) return;
  const name = state.modelProfile, scope = state.scope, input = state.modelText;
  const request = { profile: name, model: id, version: state.data.models_version };
  const args = ["team", action, "--cwd", state.project, "--scope", scope, "--request", JSON.stringify(request)];
  state.modelEpoch = (state.modelEpoch || 0) + 1;
  state.modelBusy = true;
  state.modelError = "";
  cx.spawn(async cx => {
    try {
      let d;
      try {
        d = await chain(args);
      } catch (e) {
        if (state.scope !== scope || !state.data) return;
        state.modelError = e.message;
        d = e.data?.catalog;
        if (!d) { state.modelsChanged = true; return; }
      }
      if (state.scope !== scope || !state.data) return;
      apply(state, d);
      if (!state.modelError && action === "add-model" && input?.value() === id) {
        input.set_value("");
      }
    } finally {
      state.modelBusy = false;
      if (state.modelLoad) {
        const { full } = state.modelLoad;
        state.modelLoad = null;
        state.load(cx, chain, full);
      }
      cx.notify();
    }
  });
  cx.notify();
}

export function modelSection(view, t, state, chain) {
  const box = v_flex().gap(6);
  const busy = state.loading || state.writing || state.modelBusy;
  const button = (id, label, click) => view.button(t, "team-models-" + id, label, click, { disabled: Boolean(busy) });
  box.child(button("open", "Модели профилей", cx => { state.modelsOpen = !state.modelsOpen; cx.notify(); }));
  if (!state.modelsOpen) return box;
  const profiles = Object.entries(state.data.profiles).filter(([, p]) => p.source);
  const options = profiles.map(([name, p]) => [name, profileName(name) + " · " + p.provider]);
  if (!options.some(([n]) => n === state.modelProfile)) {
    state.modelProfile = options[0]?.[0];
  }
  const p = profiles.find(([n]) => n === state.modelProfile)?.[1];
  box.child(button("refresh", "Перечитать локальные списки", cx => read(state, chain, cx)));
  if (state.modelError) box.child(small(t, hiding() ? "Ошибка каталога. Перечитайте список" : state.modelError));
  if (!p) return box.child(small(t, "Нет допущенных профилей с выбором модели"));
  box.child(select(view, t, "team-models-profile", "Профиль", state.modelProfile, options, name => {
    state.modelProfile = name;
  }, { disabled: Boolean(busy) }));
  box.child(small(t, "Локальный список: " + p.source));
  if (p.problem) box.child(small(t, p.problem));
  for (const [i, id] of Object.keys(p.models).entries()) {
    const extra = p.additions?.includes(id);
    box.child(h_flex().items_center().gap(6)
      .child(div().min_w(0).flex_1().truncate().tooltip(shownId(id)).child(shownId(id)))
      .child(small(t, extra && p.builtin?.includes(id) ? "Профиль и дополнение" : extra ? "Дополнение" : "Из профиля"))
      .when(extra, el => el.child(button("remove-" + i, "Убрать", cx => read(state, chain, cx, "remove-model", id)))));
  }
  if (p.editable && hiding()) return box.child(small(t, "Для ввода ID покажите имена"));
  if (p.editable) {
    const key = p.identity || state.modelProfile;
    state.modelInputs ??= new Map();
    if (!state.modelInputs.has(key)) state.modelInputs.set(key, InputState.new({ placeholder: "ID модели" }));
    state.modelText = state.modelInputs.get(key);
    box.child(small(t, "Для этого профиля во всех проектах на этом компьютере. Подтверждая ID, вы добавляете его без проверки на сервере."))
      .child(Input.new(state.modelText).w_full().h(28))
      .child(button("add", "Подтвердить и добавить ID", cx => read(state, chain, cx, "add-model", state.modelText.value())));
  }
  return box;
}
