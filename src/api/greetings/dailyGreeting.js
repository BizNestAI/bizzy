const LINES = [
  "Hey{name}",
  "Hello{name}",
  "Welcome back{name}",
  "What do you want to work on today{name}?",
  "What’s on your mind{name}?",
  "How can I help today{name}?",
];

function personalize(line, firstName) {
  const name = typeof firstName === "string" ? firstName.trim().split(/\s+/)[0] : "";
  return line.replace("{name}", name ? `, ${name}` : "");
}

function seededRandom(seed) {
  const x = Math.sin(seed) * 10000;
  return x - Math.floor(x);
}

export function getDailyGreeting(date = new Date(), firstName = "") {
  try {
    const stamp = typeof date === "string" ? date : date?.toISOString?.() || new Date().toISOString();
    const daySeed = Math.floor(new Date(stamp).setHours(0, 0, 0, 0) / 86400000);
    const idx = Math.floor(seededRandom(daySeed) * LINES.length);
    return personalize(LINES[idx] || LINES[0], firstName);
  } catch {
    return personalize(LINES[0], firstName);
  }
}

export function listDailyGreetings(firstName = "") {
  return LINES.map(line => personalize(line, firstName));
}

export default getDailyGreeting;
