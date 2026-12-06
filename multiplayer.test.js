"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function createClient({
  href = "https://example.test/moneycraft/",
  autoJoin = true,
  qrAvailable = true,
  ownerSession = null,
  savedAppearance = null, appearanceReadFailure = false,
  fetchImpl = async () => { throw new Error("Unexpected request"); },
} = {}) {
  class Element extends EventTarget {
    value = "";
    textContent = "";
    dataset = {};
    children = [];
    attributes = {};
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    focus() {}
    setAttribute(name, value) { this.attributes[name] = value; }
    removeAttribute(name) { delete this[name]; }
  }
  class Socket extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    sent = [];
    constructor() { super(); sockets.push(this); }
    send(message) {
      if (this.failSend) throw new Error("Connection failed");
      this.sent.push(JSON.parse(message));
    }
    close(code, reason) {
      if (code !== 1000 && (code < 3000 || code > 4999)) throw new DOMException("Invalid close code", "InvalidAccessError");
      this.closeCode = code;
      this.readyState = 3;
      const event = new Event("close");
      Object.assign(event, { code, reason });
      this.dispatchEvent(event);
    }
  }
  const sockets = [];
  const elements = new Map();
  const window = new EventTarget();
  window.location = new URL(href);
  window.history = {
    replaceState(_state, _title, url) { window.location = new URL(url, window.location.href); },
  };
  window.confirm = () => true;
  window.prompt = () => null;
  const document = {
    querySelector(selector) {
      if (!elements.has(selector)) elements.set(selector, new Element());
      return elements.get(selector);
    },
    createElement: () => new Element(),
  };
  const sessions = new Map(ownerSession ? [["moneycraft-room-owner-v1", JSON.stringify(ownerSession)]] : []);
  const saved = new Map();
  if (savedAppearance !== null) saved.set("moneycraft-avatar-prototype-v1",
    typeof savedAppearance === "string" ? savedAppearance : JSON.stringify(savedAppearance));
  const context = {
    window, document, WebSocket: Socket, CustomEvent, URL, URLSearchParams, location: window.location,
    fetch: fetchImpl,
    localStorage: { getItem(key) {
      if (appearanceReadFailure) throw new Error("Storage unavailable");
      return saved.get(key) ?? null;
    } },
    sessionStorage: {
      getItem: (key) => sessions.get(key) ?? null,
      setItem: (key, value) => sessions.set(key, value),
      removeItem: (key) => sessions.delete(key),
    },
    console: { error() {}, warn() {} },
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, "avatar-model.js"), "utf8"), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, "boss-arena.js"), "utf8"), context);
  const avatar = context.MoneycraftAvatar;
  if (qrAvailable) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "vendor/qrcode.js"), "utf8"), context);
  }
  vm.runInContext(fs.readFileSync(path.join(__dirname, "multiplayer.js"), "utf8"), context);
  if (autoJoin) {
    elements.get("#room-code").value = "ABCD23";
    elements.get("#join-room").dispatchEvent(new Event("click"));
  }
  const socket = sockets.at(-1);
  socket?.dispatchEvent(new Event("open"));
  const message = (data) => {
    const event = new Event("message");
    event.data = typeof data === "string" ? data : JSON.stringify(data);
    socket.dispatchEvent(event);
  };
  const welcome = () => message({
    v: 14, type: "welcome", payload: {
      roomCode: "ABCD23", player: { id: "self", displayName: "Builder", appearance: avatar.defaults },
      players: [], maxPlayers: 16, world: { version: 1 }, revision: 0,
    },
  });
  const emit = (type, detail) => window.dispatchEvent(new CustomEvent(`moneycraft:${type}`, { detail }));
  return { socket, sockets, message, welcome, emit, elements, window, sessions, saved, avatar };
}

test("boss test area disables room management and ignores invitation autojoin", () => {
  let requests = 0;
  const client = createClient({
    href: "https://example.test/moneycraft/?boss-test=1&room=ABCD23",
    autoJoin: false,
    fetchImpl: async () => { requests++; throw new Error("Arena must remain offline"); },
  });
  assert.equal(client.elements.get("#room-tab").hidden, true);
  assert.equal(client.elements.get("#room-view").hidden, true);
  assert.equal(client.sockets.length, 0);
  assert.equal(requests, 0);
  assert.match(client.elements.get("#world-mode").textContent, /保存／共有なし/);
});

test("browser protocol and JSON failures close using permitted application codes", () => {
  for (const [packet, expectedCode] of [
    [{ v: 3, type: "welcome" }, 4002],
    [{ v: 10, type: "welcome" }, 4002],
    [{ v: 11, type: "welcome" }, 4002],
    [{ v: 12, type: "welcome" }, 4002],
    [{ v: 13, type: "welcome" }, 4002],
    [{ v: 14, type: "welcome", payload: {} }, 4002],
    [{ v: 14, type: "player-state", payload: {} }, 4002],
    ["{invalid", 4007],
  ]) {
    const client = createClient();
    client.message(packet);
    assert.equal(client.socket.closeCode, expectedCode);
    assert.equal(client.elements.get("#room-roster-count").textContent, "0 / 16 人");
  }
});

test("motion state is forwarded unchanged and malformed motion is rejected in updates and rosters", () => {
  const state = { x: 1, y: 1, z: 1, yaw: 0, pitch: 0.3, locomotion: "rising" };
  const client = createClient();
  client.welcome();
  client.socket.sent.length = 0;
  client.emit("send-player-state", state);
  assert.deepEqual(client.socket.sent, [{ v: 14, type: "player-state", payload: state }]);
  let received;
  client.window.addEventListener("moneycraft:player-state", event => { received = event.detail.state; });
  client.message({ v: 14, type: "player-state", payload: { playerId: "other", state } });
  assert.deepEqual({ ...received }, state);
  for (const type of ["player-state", "player-joined", "welcome"]) {
    const invalid = createClient();
    invalid.welcome();
    const player = { id: "other", displayName: "Other", appearance: invalid.avatar.defaults,
      state: { ...state, locomotion: "unknown" } };
    invalid.message({ v: 14, type, payload: type === "player-state" ? { playerId: "other", state: player.state }
      : type === "player-joined" ? player : {
        roomCode: "ABCD23", player: { ...player, id: "self", state: null },
        players: [player], maxPlayers: 16, world: {}, revision: 0,
      } });
    assert.equal(invalid.socket.closeCode, 4002, type);
  }
});

test("saved appearance is sent once on entry, refreshed on return, and resent on reconnect", () => {
  const client = createClient();
  const appearance = { ...client.avatar.defaults, hair: "long", hairColor: "rose" };
  client.saved.set(client.avatar.storageKey, JSON.stringify(appearance));
  client.welcome();
  assert.deepEqual(client.socket.sent, [{ v: 14, type: "player-appearance", payload: appearance }]);
  client.window.dispatchEvent(new Event("focus"));
  client.window.dispatchEvent(new Event("pageshow"));
  assert.equal(client.socket.sent.length, 1);
  const changed = { ...appearance, accessory: "glasses" };
  client.saved.set(client.avatar.storageKey, JSON.stringify(changed));
  client.window.dispatchEvent(new Event("focus"));
  assert.equal(client.socket.sent.length, 2);
  assert.deepEqual(client.socket.sent.at(-1).payload, changed);
  client.saved.set(client.avatar.storageKey, JSON.stringify(Object.fromEntries(Object.entries(changed).reverse())));
  const storage = new Event("storage");
  storage.key = client.avatar.storageKey;
  client.window.dispatchEvent(storage);
  assert.equal(client.socket.sent.length, 2, "key order alone does not resend");
  client.welcome();
  assert.equal(client.socket.sent.length, 3, "new welcome forces a fresh appearance send");
  assert.equal(client.saved.get(client.avatar.storageKey), JSON.stringify(Object.fromEntries(Object.entries(changed).reverse())));
});

test("saved appearance is available to the local avatar even without a room or network", () => {
  const client = createClient({ autoJoin: false });
  let localAppearance;
  client.window.addEventListener("moneycraft:local-appearance", (event) => { localAppearance = event.detail; });
  const appearance = { ...client.avatar.defaults, hair: "ponytail", hairColor: "sage" };
  client.saved.set(client.avatar.storageKey, JSON.stringify(appearance));
  client.emit("request-local-appearance", null);
  assert.deepEqual(JSON.parse(JSON.stringify(localAppearance)), appearance);
  assert.equal(client.sockets.length, 0);
  client.saved.set(client.avatar.storageKey, "{invalid");
  client.window.dispatchEvent(new Event("focus"));
  assert.deepEqual(JSON.parse(JSON.stringify(localAppearance)), JSON.parse(JSON.stringify(client.avatar.defaults)));
  assert.match(client.elements.get("#avatar-sharing-status").textContent, /既定/);
  assert.equal(client.saved.get(client.avatar.storageKey), "{invalid");
});

test("bad or unavailable saved appearances report default use without overwriting data", () => {
  for (const options of [{ savedAppearance: "{bad" }, { savedAppearance: "{}" }, { appearanceReadFailure: true }]) {
    const client = createClient(options);
    const before = new Map(client.saved);
    client.welcome();
    assert.deepEqual(client.socket.sent.at(-1).payload, JSON.parse(JSON.stringify(client.avatar.defaults)));
    assert.match(client.elements.get("#avatar-sharing-status").textContent, /既定.*元の保存データ/);
    assert.deepEqual(client.saved, before);
    client.socket.failSend = true;
    client.welcome();
    assert.equal(client.socket.closeCode, 4011);
    assert.match(client.elements.get("#avatar-sharing-status").textContent, /送信できません/);
  }
});

test("appearance changes update roster metadata used to restore timed-out renderers", () => {
  const client = createClient();
  client.welcome();
  const appearance = JSON.parse(JSON.stringify(client.avatar.defaults));
  client.message({ v: 14, type: "player-joined", payload: { id: "other", displayName: "Other", appearance } });
  const changed = { ...appearance, hair: "buns" };
  let state;
  client.window.addEventListener("moneycraft:player-state", (event) => { state = event.detail; });
  client.message({ v: 14, type: "player-appearance", payload: { playerId: "other", appearance: changed } });
  client.message({ v: 14, type: "player-state", payload: {
    playerId: "other", state: { x: 1, y: 1, z: 1, yaw: 0, pitch: 0, locomotion: "grounded" },
  } });
  assert.deepEqual(JSON.parse(JSON.stringify(state.appearance)), changed);
  assert.equal(state.displayName, "Other");
  assert.equal(client.socket.closeCode, undefined);
  client.message({ v: 14, type: "player-appearance", payload: {
    playerId: "other", appearance: { ...changed, image: "invalid" },
  } });
  assert.equal(client.socket.closeCode, 4002);
});

test("invalid appearance in a welcome or join is explicitly rejected", () => {
  for (const type of ["welcome", "player-joined"]) {
    const client = createClient();
    client.welcome();
    const player = { id: "other", displayName: "Other", appearance: { ...client.avatar.defaults, style: "voxel" } };
    client.message({ v: 14, type, payload: type === "welcome"
      ? { roomCode: "ABCD23", player: { id: "self", displayName: "Builder", appearance: client.avatar.defaults },
        players: [player], maxPlayers: 16, world: {}, revision: 0 }
      : player });
    assert.equal(client.socket.closeCode, 4002);
  }
});

test("workspace tabs keep building clean by default and support keyboard navigation", () => {
  const client = createClient({ autoJoin: false });
  const buildTab = client.elements.get("#build-tab");
  const roomTab = client.elements.get("#room-tab");
  const buildView = client.elements.get("#build-view");
  const roomView = client.elements.get("#room-view");

  assert.equal(buildTab.attributes["aria-selected"], "true");
  assert.equal(buildView.hidden, false);
  assert.equal(roomView.hidden, true);

  roomTab.dispatchEvent(new Event("click"));
  assert.equal(roomTab.attributes["aria-selected"], "true");
  assert.equal(buildView.hidden, true);
  assert.equal(roomView.hidden, false);

  const keydown = new Event("keydown", { cancelable: true });
  keydown.key = "ArrowLeft";
  roomTab.dispatchEvent(keydown);
  assert.equal(buildTab.attributes["aria-selected"], "true");
  assert.equal(buildTab.tabIndex, 0);
  assert.equal(roomTab.tabIndex, -1);
});

test("world timeout closes the socket and emits room-left for solo restoration", () => {
  const client = createClient();
  client.welcome();
  let left = false;
  client.window.addEventListener("moneycraft:room-left", () => { left = true; });
  client.emit("world-protocol-error", {});
  assert.equal(client.socket.closeCode, 4002);
  assert.equal(left, true);
});

test("failed world and position sends close without InvalidAccessError", () => {
  for (const [type, payload] of [
    ["send-block-edit", { requestId: "edit-1" }],
    ["send-player-state", { x: 1, y: 1, z: 1, yaw: 0, pitch: 0, locomotion: "grounded" }],
  ]) {
    const client = createClient();
    client.welcome();
    client.socket.failSend = true;
    client.emit(type, payload);
    assert.equal(client.socket.closeCode, 4011);
  }
});

test("room invitations contain only the room code and preserve the site path", () => {
  const client = createClient({
    href: "https://example.test/moneycraft/?ownerToken=secret&release=old#private",
    ownerSession: { roomCode: "ABCD23", ownerToken: "owner-secret" },
  });
  client.welcome();
  const link = client.elements.get("#room-invite-link");
  assert.equal(link.href, "https://example.test/moneycraft/?room=ABCD23");
  assert.equal(link.hidden, false);
  const image = client.elements.get("#room-qr");
  assert.equal(image.hidden, false);
  assert.match(image.src, /^data:image\/gif;base64,/);
  assert.match(image.alt, /ABCD23/);
  const original = image.src;
  client.message({ v: 14, type: "player-joined",
    payload: { id: "other", displayName: "Other", appearance: client.avatar.defaults } });
  assert.equal(image.src, original);
});

test("opening a QR invitation prefills a validated code without connecting or changing owner rights", () => {
  const client = createClient({
    href: "https://example.test/moneycraft/?room=efgh45", autoJoin: false,
    ownerSession: { roomCode: "ABCD23", ownerToken: "owner-secret" },
  });
  assert.equal(client.elements.get("#room-code").value, "EFGH45");
  assert.equal(client.elements.get("#room-view").hidden, false);
  assert.equal(client.sockets.length, 0);
  assert.match(client.elements.get("#room-status").textContent, /EFGH45/);
  client.elements.get("#join-room").dispatchEvent(new Event("click"));
  assert.equal(client.sockets.length, 1);
  assert.equal(client.elements.get("#close-room").hidden, true);
  assert.equal(client.elements.get("#room-invite-link").href, "https://example.test/moneycraft/?room=EFGH45");
});

test("invalid invitation codes are reported without joining", () => {
  for (const room of ["", "ABC", "ABC123", "<script>", "ABCDEFG"]) {
    const client = createClient({ href: `https://example.test/?room=${encodeURIComponent(room)}`, autoJoin: false });
    assert.equal(client.sockets.length, 0);
    assert.equal(client.elements.get("#room-status").dataset.state, "error");
  }
});

test("QR generation failures keep room participation and the plain invitation link usable", () => {
  const client = createClient({ qrAvailable: false });
  client.welcome();
  assert.equal(client.elements.get("#room-qr").hidden, true);
  assert.equal(client.elements.get("#room-invite-link").hidden, false);
  assert.match(client.elements.get("#room-qr-status").textContent, /生成できません/);
  assert.equal(client.elements.get("#room-status").dataset.state, "connected");
  assert.equal(client.socket.readyState, 1);
});

test("room closure clears the old QR image and invitation link", () => {
  const client = createClient();
  client.welcome();
  client.socket.close(4001, "Room closed");
  assert.equal(client.elements.get("#room-qr").hidden, true);
  assert.equal(client.elements.get("#room-qr").src, undefined);
  assert.equal(client.elements.get("#room-invite-link").hidden, true);
  assert.equal(client.elements.get("#room-invite-link").href, undefined);
});

test("recovery links consume the token once and save the replacement owner credential", async () => {
  const calls = [];
  const client = createClient({
    href: `https://example.test/moneycraft/?room=ABCD23#recover=${"t".repeat(43)}`,
    autoJoin: false,
    fetchImpl: async (url, options) => {
      calls.push({ url: String(url), options });
      return { ok: true, status: 200, json: async () => ({ ok: true, ownerToken: "restored-owner-token" }) };
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 0);
  assert.equal(client.elements.get("#email-action").hidden, false);
  client.elements.get("#confirm-email-action").dispatchEvent(new Event("click"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/api\/rooms\/ABCD23\/recovery\/consume$/);
  assert.equal(JSON.parse(calls[0].options.body).token, "t".repeat(43));
  assert.equal(client.sessions.get("moneycraft-room-owner-v1"), JSON.stringify({
    roomCode: "ABCD23",
    ownerToken: "restored-owner-token",
  }));
  assert.equal(client.window.location.hash, "");
  assert.equal(client.sockets.length, 1);
  assert.equal(client.elements.get("#close-room").hidden, false);
});

test("teacher email verification links send only the one-time token to the API", async () => {
  const calls = [];
  const client = createClient({
    href: `https://example.test/moneycraft/?room=ABCD23#verify-email=${"v".repeat(43)}`,
    autoJoin: false,
    fetchImpl: async (url, options) => {
      calls.push({ url: String(url), options });
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 0);
  client.elements.get("#confirm-email-action").dispatchEvent(new Event("click"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/api\/rooms\/ABCD23\/teacher-email\/verify$/);
  assert.deepEqual(JSON.parse(calls[0].options.body), { token: "v".repeat(43) });
  assert.equal(client.sessions.has("moneycraft-room-owner-v1"), false);
  assert.match(client.elements.get("#room-status").textContent, /メールアドレスを確認しました/);
});

test("owner save controls load title and backups, then rename, back up, and restore", async () => {
  const calls = [];
  const backup = {
    id: "0123456789abcdef01234567",
    name: "河川整備の前",
    createdAt: Date.now(),
    revision: 3,
  };
  let workName = "新しい作品";
  let backups = [backup];
  const client = createClient({
    ownerSession: { roomCode: "ABCD23", ownerToken: "owner-secret" },
    fetchImpl: async (url, options = {}) => {
      const path = new URL(url).pathname;
      calls.push({ path, method: options.method || "GET", body: options.body && JSON.parse(options.body) });
      if (path.endsWith("/work") && options.method === "PATCH") {
        workName = JSON.parse(options.body).workName;
        return { ok: true, status: 200, json: async () => ({ ok: true, workName }) };
      }
      if (path.endsWith("/backups") && options.method === "POST") {
        const created = { ...backup, id: "abcdef0123456789abcdef01", name: JSON.parse(options.body).name };
        backups = [...backups, created];
        return {
          ok: true,
          status: 201,
          json: async () => ({ backup: created, removedBackup: null, backups }),
        };
      }
      if (path.endsWith("/restore")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, backups }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ workName, backups, activePlayers: 2 }),
      };
    },
  });
  client.welcome();
  await new Promise(setImmediate);
  assert.equal(client.elements.get("#room-work-name").textContent, "新しい作品");
  assert.equal(client.elements.get("#work-name").value, "新しい作品");
  assert.equal(client.elements.get("#backup-list").children.length, 1);

  client.elements.get("#work-name").value = "命山のある町";
  client.elements.get("#save-work-name").dispatchEvent(new Event("click"));
  await new Promise(setImmediate);
  assert.equal(client.elements.get("#room-work-name").textContent, "命山のある町");

  client.elements.get("#backup-name").value = "堤防づくりのあと";
  client.elements.get("#create-backup").dispatchEvent(new Event("click"));
  await new Promise(setImmediate);
  assert.equal(client.elements.get("#backup-list").children.length, 2);

  client.elements.get("#backup-list").children[0].children.at(-1).dispatchEvent(new Event("click"));
  await new Promise(setImmediate);
  assert.ok(calls.some(({ method, path }) => method === "PATCH" && path.endsWith("/work")));
  assert.ok(calls.some(({ method, path }) => method === "POST" && path.endsWith("/backups")));
  assert.ok(calls.some(({ method, path }) => method === "POST" && path.endsWith("/restore")));
});

test("ending a class closes participants but keeps the owner's room code and session", async () => {
  let client;
  client = createClient({
    ownerSession: { roomCode: "ABCD23", ownerToken: "owner-secret" },
    fetchImpl: async (url) => {
      assert.match(String(url), /\/api\/rooms\/ABCD23\/end$/);
      client.socket.close(4003, "Class ended; work saved");
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  client.welcome();
  client.elements.get("#end-class").dispatchEvent(new Event("click"));
  await new Promise(setImmediate);
  assert.equal(client.sessions.has("moneycraft-room-owner-v1"), true);
  assert.equal(client.elements.get("#room-share-code").textContent, "ABCD23");
  assert.match(client.elements.get("#room-status").textContent, /作品は保存されています/);
});
