import { View, div } from "gpui-kit";
import { Input, InputState, h_flex, v_flex } from "gpui-base";
import { checking, closeOverlay, props, settings, theme } from "herdr";
import { chosen, language, settle } from "./i18n.js";
import { Chats, project } from "./chats.js";

const APPS = "https://my.telegram.org/apps";
const say = (ru, en) => language() === "ru" ? ru : en;
const messages = {
  private: ["Сначала включите показ имен.", "Show names first."],
  remote: ["Чаты доступны в локальном пространстве.", "Switch to a local space to manage chats."],
  folder: ["Выберите папку проекта с локальным хранилищем.", "Choose a project folder with local storage."],
  missing: ["Установите workflow-chat в ~/.local/bin.", "Install workflow-chat in ~/.local/bin."],
  broken: ["Проверьте ссылку и версию workflow-chat.", "Check the workflow-chat link and version."],
  failed: ["Не удалось прочитать список. Проверьте папку проекта и права доступа.", "Could not read the list. Check the project folder and permissions."],
  refused: ["Команда отклонена. Обновите список и проверьте доступ.", "Command rejected. Refresh the list and check access."],
  uncertain: ["Проверьте вкладки перед повторным запуском.", "Check your tabs before trying again."],
  invalid: ["Имя до 24 символов из a-z, 0-9, _ и -. Первый символ буква или цифра.", "Use 1-24 characters from a-z, 0-9, _ and -. Start with a letter or digit."],
  reserved: ["Для этого имени доступ отозван. Подключите чат снова или выберите другое имя для временного доступа.", "Access was revoked. Reconnect this chat or use another name for temporary access."],
  linkedName: ["Этот чат уже подключен.", "This chat is already connected."],
  copiedSetup: ["Команда входа скопирована. Вставьте ее в личный Terminal, после входа обновите список.", "Sign-in command copied. Paste it in your private Terminal, then refresh the list."],
  bound: ["Чат подключен.", "Chat connected."],
  cancelled: ["Выбор отменен.", "Selection cancelled."],
  occupied: ["Служба занята другим запросом. Повторите чуть позже.", "The service is busy with another request. Try again shortly."],
  conflict: ["Имя уже связано с другим чатом, не совпадает с сохраненной копией или для него открыт временный доступ. Выберите прежний чат или другое имя, временный доступ закройте по Ctrl+C в Terminal.", "The name is tied to another chat, does not match its saved archive, or has temporary access open. Pick the earlier chat or another name; stop temporary access with Ctrl+C in Terminal."],
  revoked: ["Доступ отозван. Сохраненные копии остались.", "Access revoked. Saved archives are kept."],
  unanswered: ["Ответа нет. Проверьте список, прежде чем повторять.", "No answer. Check the list before trying again."],
  linked: ["Подключен, архив еще не скачан", "Connected, no archive yet"],
  hidden: ["Имя занято. Верните чат из убранных.", "That name is in use. Restore the removed chat."],
  copied: ["Команда скопирована. Вставьте в личный Terminal.", "Command copied. Paste it in your private Terminal."],
  running: ["Загрузка уже запрошена. Проверьте вкладки.", "Download already requested. Check your tabs."],
  started: ["Запрос принят. Следите за загрузкой во вкладке, затем обновите список.", "Request accepted. Check progress in the tab, then refresh the list."],
  hide: ["Чат убран. Копия сохранена.", "Chat removed. Archive kept."],
  restore: ["Чат возвращен в список.", "Chat restored."],
  idle: ["Обход завершен", "Scan complete"],
  partial: ["Загружено частично", "Partial archive"],
  unstarted: ["Нет сохраненных страниц", "No saved pages"],
  busy: ["Архив занят", "Archive busy"],
  unavailable: ["Архив недоступен", "Archive unavailable"],
};
const note = key => say(...messages[key]);
const line = (text, color) => div().text_size(13).text_color(color).child(text);
const group = () => h_flex().items_center().gap(6);
const card = t => v_flex().p(12).rounded(9).bg(t.surface).gap(8).flex_none();

function button(t, id, label, action, primary = false) {
  return group().id("tg-" + id).flex_none().h(28).px(10).rounded(6).text_size(13)
    .bg(primary ? t.solid : t.raised).text_color(primary ? t.solid_foreground : t.foreground)
    .cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground))
    .on_click((_e, cx) => action(cx)).child(label);
}

export default class Telegram extends View {
  init(_p, cx) {
    this.overlay = props()?.overlay;
    this.handle = cx.focus_handle();
    this.handle.focus();
    if (checking()) return;
    this.follow(cx);
    cx.timer.every(500, cx => this.follow(cx));
  }

  follow(cx) {
    if (this.closed) return;
    const context = project();
    if (this.chats?.context.key !== context.key || this.chats?.stale) this.change(context, context.dir, cx);
  }

  change(context, dir, cx) {
    this.chats?.close();
    const c = this.chats = new Chats(context, dir);
    if (!context.space) { cx.notify(); return; }
    if (dir && !chosen()) settle(cx);
    c.input = InputState.new({ placeholder: "demo" });
    if (dir) c.load(cx);
    else cx.notify();
  }

  close() {
    this.closed = true;
    if (!this.chats?.closed) this.chats?.close();
  }

  dismiss() {
    this.close();
    if (this.overlay) closeOverlay(this.overlay);
  }

  stack() {
    return (this.narrow ? v_flex() : group()).gap(8);
  }

  service(t, c) {
    const box = card(t);
    const copy = () => button(t, "setup", say("Скопировать команду входа", "Copy sign-in command"), cx => c.copySetup(cx), true);
    if (c.service === "setup") {
      return box.child(line(say("Нужен разовый вход в Telegram", "One-time Telegram sign-in needed"), t.foreground))
        .child(line(say("Команда входа спросит API ID и API hash вашего приложения Telegram, телефон и код. Вводите их только в личном Terminal, не в панель и не в чат с агентом.",
          "The sign-in command asks for your Telegram app's API ID and API hash, phone and code. Enter them only in your private Terminal, never in this panel or an agent chat."), t.muted))
        .child(line(say("Где взять API ID и API hash: откройте ссылку, войдите по номеру телефона, в API development tools создайте приложение, если его еще нет.",
          "Where to get the API ID and API hash: open the link, sign in with your phone number and create an app in API development tools if you have none yet."), t.muted))
        .child(this.stack().child(button(t, "apps", "https://my.telegram.org/apps", cx => cx.open_url(APPS))).child(copy()));
    }
    if (c.service === "expired") {
      return box.child(line(say("Telegram завершил сеанс.", "Your Telegram session has ended."), t.foreground))
        .child(line(say("В личном Terminal выполните workflow-chat reauth. Войдите в тот же аккаунт, чтобы сохранить привязки чатов. Код и пароль вводите только в Terminal.",
          "Run workflow-chat reauth in your private Terminal. Sign in to the same account to keep your chat links. Enter the code and password only in Terminal."), t.muted))
        .child(copy());
    }
    if (c.service === "locked") {
      return box.child(line(say("Проверьте сохраненный вход", "Sign in again"), t.foreground))
        .child(line(say("Служба не может открыть сохраненный вход. Проверьте, что Связка ключей macOS разблокирована, и повторите вход в личном Terminal, затем обновите список.",
          "The service cannot open the saved sign-in. Check that the macOS Keychain is unlocked, sign in again in your private Terminal, then refresh the list."), t.muted))
        .child(group().child(copy()));
    }
    if (c.service === "offline") {
      return box.child(line(say("Служба Telegram остановлена", "Telegram service is stopped"), t.foreground))
        .child(group().child(button(t, "start", say("Запустить службу", "Start service"), cx => c.load(cx, "start"), true)));
    }
    if (c.service === "busy") return box.child(line(say("Служба занята другим запросом. Обновите список чуть позже.", "The service is busy with another request. Refresh the list shortly."), t.muted));
    return box.child(line(say("Служба готова. Новый чат подключается без ключей и кодов.", "Service ready. New chats connect without keys or codes."), t.muted));
  }

  add(t, c) {
    const name = c.prepared;
    const box = card(t);
    if (!name) {
      const ready = c.service === "ready";
      const buttons = this.stack();
      if (ready) buttons.child(button(t, "bind", say("Подключить чат", "Connect chat"), cx => c.bind(cx, c.input.value()), true));
      buttons.child(button(t, "prepare", say("Временный доступ", "Temporary access"), cx => c.prepare(cx, c.input.value()), !ready));
      return box.child(line(say("Придумайте короткое имя, например demo. До 24 символов, строчные a-z, цифры, _ и -.",
        "Name the chat in Latin letters: lowercase a-z, digits, _ and -, up to 24 characters. For example demo."), t.muted))
        .child(div().min_w(0).child(Input.new(c.input).w_full().h(28)))
        .child(line(ready
          ? say("Подключить чат: откроется окно macOS, выберите в нем чат и подтвердите доступ к истории и вложениям.",
            "Connect chat opens a macOS window: pick the chat there and confirm access to history and files.")
          : say("Подключение заработает после входа. Пока можно открыть временный доступ через Terminal.",
            "Connecting works after sign-in. Until then you can open temporary access via Terminal."), t.muted))
        .child(buttons);
    }
    return box.child(line(say("Временный доступ к чату ", "Temporary access for ") + name, t.foreground))
      .child(line(say("1. Запустите команду в личном Terminal. Сверьте ID чата, введите YES и оставьте окно открытым.",
        "1. Run in a private Terminal. Check the chat ID, enter YES and leave the window open."), t.muted))
      .child(button(t, "copy", say("Скопировать команду", "Copy command"), cx => c.copy(cx, name)))
      .child(line(say("2. Скачайте историю с вложениями до 256 МиБ каждое. Чтобы закрыть доступ, нажмите Ctrl+C в Terminal.",
        "2. Download history with files up to 256 MiB each. Stop access with Ctrl+C in Terminal."), t.muted))
      .child(group().child(button(t, "download", say("Скачать", "Download"), cx => c.sync(cx, name), true))
        .child(button(t, "cancel", say("Закрыть", "Close"), cx => { c.prepared = c.notice = null; cx.notify(); })));
  }

  row(t, c, r) {
    const { name, state, messages, last_utc, access } = r;
    const box = card(t);
    const head = group().child(div().flex_1().child(name));
    const revoke = () => button(t, "revoke-" + name, say("Отозвать доступ", "Revoke access"), cx => {
      c.revoking = name;
      c.pending = c.prepared = c.notice = null;
      cx.notify();
    });
    if (state === "hidden" && c.revoking !== name) {
      return box.child(head.child(access ? revoke() : button(t, "restore-" + name, say("Вернуть", "Restore"), cx => c.load(cx, "restore", name))));
    }
    box.child(head);
    if (c.revoking === name) {
      return box.child(line(say("Отозвать доступ к " + name + "? Служба перестанет выдавать свежие сообщения этому проекту. Сохраненные копии останутся.",
        "Revoke access to " + name + "? The service stops serving fresh messages to this project. Saved archives are kept."), t.foreground))
        .child(group().child(button(t, "confirm-revoke-" + name, say("Отозвать", "Revoke"), cx => c.load(cx, "revoke", name), true))
          .child(button(t, "keep-revoke-" + name, say("Отмена", "Cancel"), cx => { c.revoking = null; cx.notify(); })));
    }
    box.child(line(note(state), t.muted));
    if (messages !== null) {
      const date = last_utc ? "   " + last_utc.slice(0, 16).replace("T", " ") + " UTC" : "";
      box.child(line(say("Сообщений ", "Messages ") + messages + date, t.muted));
    }
    const sync = () => button(t, "sync-" + name, say("Обновить архив", "Sync archive"), cx => c.sync(cx, name));
    if (access) {
      const actions = this.stack();
      if (messages !== null || state === "linked") actions.child(sync());
      return box.child(actions.child(revoke()))
        .child(line(say("Чтобы убрать чат из списка, сначала отзовите доступ.", "To remove the chat from the list, revoke access first."), t.muted));
    }
    if (messages === null) return box;
    if (c.pending === name) {
      return box.child(line(say("Убрать из списка? Копия сохранится. Временный доступ, если открыт, закрывается по Ctrl+C в Terminal. Другие программы вашего профиля по-прежнему смогут читать копию.",
        "Remove from list? The archive is kept. Temporary access, if open, stops with Ctrl+C in Terminal. Other programs under your account can still read the archive."), t.foreground))
        .child(group().child(button(t, "confirm-" + name, say("Убрать", "Remove"), cx => c.load(cx, "hide", name), true))
          .child(button(t, "keep-" + name, say("Отмена", "Cancel"), cx => { c.pending = null; cx.notify(); })));
    }
    const actions = this.stack();
    if (c.service === "ready") actions.child(button(t, "bind-" + name, say("Подключить", "Connect"), cx => c.bind(cx, name), true));
    if (!c.reserved.has(name)) actions.child(sync())
      .child(button(t, "access-" + name, say("Временный доступ", "Temporary access"), cx => c.prepare(cx, name)));
    return box.child(actions.child(button(t, "hide-" + name, say("Убрать", "Remove"), cx => {
        c.pending = name;
        c.prepared = c.revoking = c.notice = null;
        cx.notify();
      })));
  }

  render(cx) {
    const t = theme();
    const ctx = project();
    if (this.chats && this.chats.context.key !== ctx.key) this.chats.stale = true;
    const c = this.chats;
    const root = v_flex().size_full().min_h(0).p(16).gap(12).bg(t.popover).text_color(t.foreground)
      .track_focus(this.handle).on_key_down((e, cx) => {
        if (e.key === "escape") { cx.stop_propagation(); this.dismiss(); }
      }).on_size_change(({ width }, cx) => {
        const narrow = width / (settings()?.zoom || 1) < 510;
        if (narrow !== this.narrow) { this.narrow = narrow; cx.notify(); }
      });
    const header = group().child(div().flex_1().text_size(18).child("Telegram"));
    if (c?.current() && c.dir && !c.busy) header.child(button(t, "refresh", say("Обновить список", "Refresh list"), cx => c.load(cx)));
    root.child(header.child(button(t, "close", say("Закрыть", "Close"), () => this.dismiss())));
    if (!ctx.space) return root.child(line(note(ctx.key), t.muted));
    if (!c?.current()) return root;
    const path = c.dir || note("folder");
    const folder = this.stack().child(line(path, t.foreground).min_w(0).tooltip(path));
    if (!c.busy) folder.child(button(t, "pick", say("Сменить папку", "Change folder"),
      cx => c.pick(cx, (dir, cx) => this.change(ctx, dir, cx), say("Папка проекта", "Project folder"))));
    root.child(folder);
    if (c.busy) {
      return root.child(line(c.binding
        ? say("Выберите чат в окне macOS и подтвердите доступ. Окно может открыться под другими окнами. Ждем до 5 минут.",
          "Pick the chat in the macOS window and confirm access. It may open behind other windows. Waiting up to 5 minutes.")
        : say("Подождите...", "Please wait..."), t.muted));
    }
    if (c.notice) root.child(line(note(c.notice), t.foreground));
    if (!c.list) return root;
    const count = c.list.filter(r => r.state === "hidden").length;
    const tabs = group().child(line(say("Чаты проекта", "Project chats") + " (" + (c.list.length - count) + ")", t.muted));
    if (count) tabs.child(button(t, "removed", c.removed ? say("К чатам", "Back to chats") : say("Убранные", "Removed") + " (" + count + ")", cx => {
      c.removed = !c.removed;
      c.pending = c.prepared = c.revoking = c.notice = null;
      cx.notify();
    }));
    const list = v_flex().id(c.prepared ? "tg-access" : c.removed ? "tg-removed" : "tg-active")
      .flex_1().min_h(0).gap(10).overflow_y_scrollbar();
    if (c.removed) {
      for (const r of c.list) if (r.state === "hidden") list.child(this.row(t, c, r));
    } else {
      list.child(this.service(t, c)).child(this.add(t, c));
      const shown = c.list.filter(r => r.state !== "hidden");
      for (const [access, title] of [[true, say("Подключенные: свежие сообщения через службу", "Connected: fresh messages via the service")],
        [false, say("Локальные копии: только чтение сохраненного", "Local archives: read saved history only")]]) {
        const part = shown.filter(r => r.access === access);
        if (!part.length) continue;
        list.child(line(title, t.muted));
        for (const r of part) list.child(this.row(t, c, r));
      }
    }
    root.child(tabs);
    return root.child(list);
  }
}
