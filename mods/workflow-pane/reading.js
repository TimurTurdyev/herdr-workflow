const tokens = n => n >= 1000000 ? Number((n / 1000000).toFixed(2)) + "M" :
  n >= 1000 ? Number((n / 1000).toFixed(n < 10000 ? 1 : 0)) + "k" : String(n);

function age(at, now) {
  if (!(at > 0 && at <= now)) return "";
  const mins = Math.floor((now - at) / 60000);
  return mins < 1 ? "только что" : mins < 60 ? mins + " мин назад" : Math.floor(mins / 60) + " ч назад";
}

function stamp(ms) {
  const d = new Date(ms), pad = n => String(n).padStart(2, "0");
  return pad(d.getDate()) + "." + pad(d.getMonth() + 1) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
}

// The CLI's own percentage may be taken against a profile threshold the header cannot see,
// so without a known threshold it is shown as the CLI's, never as a share of the window.
function cliReading(s, set) {
  const used = s.used != null;
  // Claude never compacts later than its window, whatever autoCompactWindow says.
  const over = set > 0 && s.window > 0 && set > s.window;
  const limit = over ? s.window : set;
  const own = used && limit > 0;
  const pct = own ? Math.floor(100 * s.used / limit) : s.percent ?? null;
  const basis = own ? (over ? "окна" : "порога") : pct != null ? "CLI" : null;
  const amount = used ? tokens(s.used) : "";
  const share = pct != null ? pct + "% " + (basis === "CLI" ? "по CLI" : basis) : "";
  const scale = own ? share + " " + tokens(limit) : share;
  const rest = over ? ["порог " + tokens(set) + " выше окна"] :
    [!own && set > 0 && "порог " + tokens(set), s.window && s.window !== limit && "окно " + tokens(s.window)];
  const measured = used || pct != null;
  return {
    pct,
    context: measured ? [amount, scale, ...rest].filter(Boolean).join(" · ") : "нет замера",
    short: measured ? [amount, share].filter(Boolean).join(" · ") : "нет замера",
    compact: pct != null ? pct + "% " + basis : amount || "нет замера",
    details: [
      used && "Контекст: " + s.used + " токенов",
      own && "Использовано " + pct + "% от " + (over ? "окна " : "порога сжатия ") + limit,
      s.window && "Окно модели: " + s.window,
      set > 0 && !over && "Порог сжатия: " + set,
      over && "Заданный порог сжатия " + set + " выше окна модели" + (own ? ", доля считается от окна" : ""),
      s.percent != null && "По данным CLI использовано " + s.percent + "%",
      !(set > 0) && "Порог сжатия неизвестен",
    ],
  };
}

function ownReading(s, set) {
  const limit = s.thresholdPercent ? null : set;
  const divisor = s.used != null && limit ? limit : s.window;
  const pct = s.used != null && divisor ? Math.floor(100 * s.used / divisor) : s.percent;
  const basis = limit && s.used != null ? "порога" : "окна";
  const share = pct === 0 && s.used > 0 && divisor ? "<1%" : pct + "%";
  const ratio = s.used != null ? tokens(s.used) + (divisor ? "/" + tokens(divisor) : "") : "";
  const context = [ratio, pct != null ? share : ""].filter(Boolean).join(" · ") || "нет замера";
  return {
    pct, context, short: context,
    compact: pct != null ? share + " " + basis : context,
    details: [
      s.used != null && "Контекст: " + s.used + " токенов",
      pct != null && "Использовано " + share + " от " + (basis === "порога" ? "порога сжатия" : "окна"),
      s.window && "Окно модели: " + s.window,
      set && "Порог сжатия: " + set,
      s.thresholdPercent && "Порог сжатия от окна: " + s.thresholdPercent + "%",
    ],
  };
}

export function reading(kind, s, now) {
  const set = s.threshold || (s.thresholdPercent && s.window ? Math.floor(s.window * s.thresholdPercent / 100) : null);
  const { pct, context, short, compact, details: lines } = (kind === "claude" ? cliReading : ownReading)(s, set);
  const details = [...lines, s.measured > 0 && s.measured <= now && "Контекст обновлен: " + age(s.measured, now)].filter(Boolean);
  const quotas = [];
  for (const [key, name] of [["short", "5ч"], ["week", "Нед"]]) {
    if (kind === "grok" && key === "short") continue;
    const q = (s.rates ?? s)[key];
    const valid = q && Number.isFinite(q.pct) && q.at > 0 && q.at <= now && now < q.reset;
    if (!(kind === "codex" && key === "short" && !q && s.rates?.week)) {
      const item = { name, pct: valid ? q.pct : null };
      if (valid && now - q.at >= 15 * 60000) item.age = age(q.at, now);
      quotas.push(item);
    }
    const label = key === "week" ? "Неделя" : "5 часов";
    details.push(valid ? label + ": использовано " + q.pct + "%, сброс " + stamp(q.reset) + ", замер " + age(q.at, now) :
      label + ": " + (q?.reset <= now ? "после сброса нет замера" : "нет замера"));
  }
  const pressure = s.thresholdPercent && set && s.used != null ? Math.floor(100 * s.used / set) : pct;
  return { context, short, compact, pct, pressure, details, quotas };
}

// Glyphs of the monospace UI font are 0.6 of its size wide; a proportional font is narrower.
const span = (text, size) => text.length * size * 0.6;

export function quotaText(q, verbose) {
  if (q.pct == null) return q.name + " н/д";
  const suffix = q.age ? (verbose ? " (" + q.age + ")" : "*") : "";
  return q.name + " " + q.pct + "%" + (verbose ? " использовано" : "") + suffix;
}

// Every other item of the header is fixed width and the info text shrinks to nothing: the reading takes what is left.
export function contextLabel(data, h) {
  if (h.tiny) return data.compact;
  const items = [
    h.icon && 14,
    h.room && Math.min(110, span(h.profile || "", 11) + 10),
    span(h.address, 12.5),
    h.zoomed != null && 26 + (h.zoomed ? 5 + span(h.zoomed, 11) : 0),
    0,
    ...(h.wide ? data.quotas.map(q => span(quotaText(q, h.available >= 800), 11)) : []),
    { working: 12, blocked: 12 + span("Needs you", 10.5), done: 7 }[h.status],
    ...(h.hovered ? [20, 20, 20, 20] : []),
  ].filter(Number.isFinite);
  const free = h.width - 12 - items.reduce((sum, w) => sum + w + 6, 0);
  const fits = text => span(text, 12.5) <= free;
  const full = "Контекст " + data.context;
  return h.available >= 650 && fits(full) ? full : [data.context, data.short].find(fits) ?? data.compact;
}
