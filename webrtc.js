const SIGNAL_HOST = 'stable.okeysexsex.workers.dev';
const SIGNAL_HTTP = 'https://' + SIGNAL_HOST;
const PROBE_TIMEOUT = 5000;

const Net = {
  mode: null, ws: null, es: null, ssePeerId: null,
  queue: [], flushing: false, generation: 0,
  roomId: null, onMessage: null, onStatus: null,

  reset() {
    this.generation += 1;
    this.queue = []; this.flushing = false;
    if (this.ws) {
      this.ws.onopen = this.ws.onmessage = this.ws.onerror = this.ws.onclose = null;
      try { this.ws.close(); } catch (e) {}
      this.ws = null;
    }
    if (this.es) {
      this.es.onopen = this.es.onmessage = this.es.onerror = null;
      try { this.es.close(); } catch (e) {}
      this.es = null;
    }
    this.ssePeerId = null;
  },

  async connect(roomId, onMessage, onStatus) {
    this.reset();
    this.roomId = roomId;
    this.onMessage = onMessage;
    this.onStatus = onStatus;
    const gen = this.generation;
    onStatus('probe');
    const ok = await this.tryWebSocket(gen);
    if (ok || gen !== this.generation) return ok;
    onStatus('fallback');
    return this.trySse(gen);
  },

  tryWebSocket(gen) {
    return new Promise((resolve) => {
      let settled = false, socket = null;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!ok && socket) {
          socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
          try { socket.close(); } catch (e) {}
          if (this.ws === socket) this.ws = null;
        }
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), PROBE_TIMEOUT);
      try { socket = new WebSocket('wss://' + SIGNAL_HOST + '/ws/' + this.roomId); }
      catch (e) { finish(false); return; }
      this.ws = socket;
      socket.onopen = () => {
        if (gen !== this.generation) { finish(false); return; }
        this.mode = 'ws';
        this.onStatus('ws');
        finish(true);
      };
      socket.onmessage = (ev) => { if (gen === this.generation) this.onMessage(ev.data); };
      socket.onerror = () => finish(false);
      socket.onclose = (ev) => {
        if (!settled) { finish(false); return; }
        if (gen !== this.generation) return;
        if (ev.code === 4001) { this.onStatus('full'); return; }
        if (ev.code === 4000) { this.onStatus('expired'); return; }
        this.onStatus('reconnect');
        setTimeout(() => {
          if (gen === this.generation) this.connect(this.roomId, this.onMessage, this.onStatus);
        }, 1500);
      };
    });
  },

  trySse(gen) {
    return new Promise((resolve) => {
      let settled = false, source = null;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!ok && source) {
          try { source.close(); } catch (e) {}
          if (this.es === source) this.es = null;
        }
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), PROBE_TIMEOUT);
      try { source = new EventSource(SIGNAL_HTTP + '/sse/' + this.roomId); }
      catch (e) { finish(false); return; }
      this.es = source;
      source.onopen = () => {
        if (gen !== this.generation) { finish(false); return; }
        this.mode = 'sse';
        this.onStatus('sse');
        finish(true);
      };
      source.onmessage = (ev) => {
        if (gen !== this.generation || !ev.data) return;
        try {
          const obj = JSON.parse(ev.data);
          if (obj && obj.type === 'init' && obj.peerId != null) {
            this.ssePeerId = obj.peerId;
            return;
          }
        } catch (e) {}
        this.onMessage(ev.data);
      };
      source.onerror = () => {
        if (!settled) {
          if (source.readyState === EventSource.CLOSED) finish(false);
          return;
        }
        if (gen !== this.generation) return;
        this.onStatus(source.readyState === EventSource.OPEN ? 'sse' : 'reconnect');
      };
    });
  },

  send(payload) {
    if (this.mode === 'ws' && this.ws && this.ws.readyState === 1) {
      try { this.ws.send(payload); return true; } catch (e) { return false; }
    }
    if (this.mode === 'sse') { this.queue.push(payload); this.flush(); return true; }
    return false;
  },

  async flush() {
    if (this.flushing) return;
    this.flushing = true;
    while (this.queue.length && this.roomId) {
      const payload = this.queue.shift();
      let ok = false;
      for (let attempt = 0; attempt < 3 && !ok; attempt++) {
        try {
          const url = SIGNAL_HTTP + '/pub/' + this.roomId +
            (this.ssePeerId != null ? '?p=' + encodeURIComponent(this.ssePeerId) : '');
          const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain' },
            body: payload, cache: 'no-store'
          });
          ok = res.ok;
        } catch (e) { ok = false; }
        if (!ok) await new Promise(r => setTimeout(r, 350 * (attempt + 1)));
      }
      if (!ok) UI.toast('Сигнал не доставлен');
    }
    this.flushing = false;
  }
};

const Session = {
  mode: null,
  security: 'fast',
  roomId: null,
  key: null,
  pc: null, dc: null,
  iceServers: null,
  pendingIce: [],
  closedByUser: false,
  restartTimer: null,
  hasTurn: false,
  generation: 0,
  outSignalN: 0,
  inSignalMaxN: 0,
  outAppN: 0,
  inAppMaxN: 0,
  signalQueue: Promise.resolve(),
  appQueue: Promise.resolve(),

  myKp: null, myAlg: null,
  appKey: null, appSharedSecret: null,
  sasWords: [], verified: false,
  kxReady: null, kxResolve: null,

  resetSignalCounters() {
    this.outSignalN = 0;
    this.inSignalMaxN = 0;
  },

  resetAppCounters() {
    this.outAppN = 0;
    this.inAppMaxN = 0;
  },

  async create(security) {
    this.close();
    this.security = security || 'fast';
    const secret = CryptoSystem.randomBytes(16);
    const hash = CryptoSystem.b64encode(secret);
    await this.start(secret, 'host');
    const prefix = this.security === 'secret' ? 's:' : '';
    history.replaceState(null, '', '#' + prefix + hash);
    return location.origin + location.pathname + '#' + prefix + hash;
  },

  async join(link) {
    const text = String(link).trim();
    const idx = text.indexOf('#');
    if (idx === -1) throw new Error('invalid link');
    let hash = text.slice(idx + 1).split(/[\s?&]/)[0];
    let security = 'fast';
    if (hash.startsWith('s:')) { security = 'secret'; hash = hash.slice(2); }
    const secret = CryptoSystem.b64decode(hash);
    if (secret.length !== 16) throw new Error('invalid link');
    this.close();
    this.security = security;
    await this.start(secret, 'guest');
  },

  async start(secret, mode) {
    this.closedByUser = false;
    this.mode = mode;
    const derived = await CryptoSystem.deriveRoom(secret);
    this.roomId = derived.roomId;
    this.key = derived.key;
    UI.diag({ room: this.roomId, sdp: '—', ice: 'idle' });
    UI.setWaitMode(this.security);

    this.iceServers = await this.fetchIce();
    this.hasTurn = this.iceServers.some(
      s => String(Array.isArray(s.urls) ? s.urls[0] : s.urls).startsWith('turn')
    );
    UI.diag({ turn: this.hasTurn ? 'настроен' : 'нет (только STUN)' });

    if (this.security === 'secret') this._newKxPromise();

    this.setupPeer();
    const ok = await Net.connect(
      this.roomId,
      (raw) => this.onSignal(raw),
      (state) => this.onNetState(state)
    );
    if (!ok && !this.closedByUser) {
      UI.diag({ signal: 'недоступен' });
      UI.fatal('Сигнальный сервер недоступен');
    }
  },

  _newKxPromise() {
    this.kxReady = new Promise((resolve, reject) => {
      this.kxResolve = resolve;
      setTimeout(() => reject(new Error('kx timeout')), 20000);
    });
    this.kxReady.catch(() => {});
  },

  async fetchIce() {
    try {
      const r = await fetch(SIGNAL_HTTP + '/turn', { cache: 'no-store' });
      if (r.ok) {
        const j = await r.json();
        if (j.iceServers) return Array.isArray(j.iceServers) ? j.iceServers : [j.iceServers];
      }
    } catch (e) {}
    return [
      { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
      { urls: 'stun:stun.cloudflare.com:3478' }
    ];
  },

  onNetState(state) {
    const labels = {
      probe: 'проверка WebSocket…',
      fallback: 'WebSocket недоступен → резервный канал',
      ws: 'WebSocket',
      sse: 'резервный канал (HTTPS)',
      reconnect: 'переподключение…',
      full: 'комната занята',
      expired: 'комната истекла'
    };
    UI.diag({ signal: labels[state] || state });
    if (state === 'full') { UI.fatal('Комната уже занята двумя устройствами'); return; }
    if (state === 'expired') { UI.fatal('Срок действия комнаты истёк'); return; }
    UI.signalState(state === 'reconnect' ? 'waiting' : 'linked');
  },

  send(obj) {
    const gen = this.generation;
    const task = async () => {
      if (gen !== this.generation) return false;
      if (!this.key) return false;
      this.outSignalN += 1;
      const envelope = await CryptoSystem.seal(this.key, obj, this.outSignalN);
      Net.send(JSON.stringify(envelope));
      return true;
    };
    this.signalQueue = this.signalQueue.then(task, task);
    return this.signalQueue;
  },

  _sendApp(msg) {
    const gen = this.generation;
    const task = async () => {
      if (gen !== this.generation) return false;
      if (!this.dc || this.dc.readyState !== 'open') return false;
      if (!this.verified) return false;
      if (this.security === 'secret') {
        if (!this.appKey) return false;
        try {
          this.outAppN += 1;
          const env = await CryptoSystem.seal(this.appKey, msg, this.outAppN);
          this.dc.send(JSON.stringify({ type: 'enc', ...env }));
          return true;
        } catch (e) { return false; }
      }
      try { this.dc.send(JSON.stringify(msg)); return true; }
      catch (e) { return false; }
    };
    this.appQueue = this.appQueue.then(task, task);
    return this.appQueue;
  },

  async restartKx() {
    this.appSharedSecret = null;
    this.appKey = null;
    this.verified = false;
    this.sasWords = [];
    this.resetAppCounters();
    this._newKxPromise();
    const { kp, alg } = await CryptoSystem.generateKeyPair();
    this.myKp = kp;
    this.myAlg = alg;
    const myPub = await CryptoSystem.exportPublicKey(kp);
    await this.send({ type: 'kx-pub', alg, pub: CryptoSystem.b64encode(myPub) });
  },

  async handleKx(msg) {
    if (!msg.pub || !msg.alg || !this.myKp) return;
    try {
      const peerPub = await CryptoSystem.importPublicKey(msg.alg, CryptoSystem.b64decode(msg.pub));
      const shared = await CryptoSystem.deriveShared(this.myKp.privateKey, peerPub);
      this.appSharedSecret = shared;
      this.appKey = await CryptoSystem.deriveAppKey(shared);
      if (this.kxResolve) { const r = this.kxResolve; this.kxResolve = null; r(); }
    } catch (e) {}
  },

  async makeOffer() {
    if (!this.pc || this.pc.localDescription) return;
    await this.pc.setLocalDescription(await this.pc.createOffer());
    UI.diag({ sdp: 'offer отправлен' });
    this.send({ type: 'sdp', sdp: this.pc.localDescription.toJSON() });
  },

  async onSignal(raw) {
    let m;
    try { m = JSON.parse(raw); } catch (e) { return; }

    if (m.type === 'peer-joined') {
      clearTimeout(this.restartTimer);
      this.resetSignalCounters();
      UI.signalState('paired');
      if (this.security === 'secret') await this.restartKx();
      if (this.mode === 'host') await this.makeOffer();
      else if (this.pc && !this.pc.remoteDescription) this.send({ type: 'hello' });
      return;
    }
    if (m.type === 'peer-left') { UI.peerLeft(); this.scheduleRestart(); return; }
    if (m.type === 'waiting') { UI.signalState('waiting'); return; }
    if (m.type === 'room-full') { UI.fatal('Комната уже занята'); return; }
    if (m.type === 'room-expired') { UI.fatal('Срок действия комнаты истёк'); return; }
    if (!m.i || !m.c) return;

    let msg;
    try {
      msg = await CryptoSystem.open(this.key, m, this.inSignalMaxN);
    } catch (e) { return; }
    if (m.n > this.inSignalMaxN) this.inSignalMaxN = m.n;
    if (!msg || typeof msg !== 'object' || !msg.type) return;

    if (msg.type === 'kx-pub') { await this.handleKx(msg); return; }

    if (msg.type === 'hello' && this.mode === 'host') {
      if (this.pc.localDescription && (!this.dc || this.dc.readyState !== 'open')) this.restartPeer();
      await this.makeOffer();
      return;
    }
    if (msg.type === 'sdp' && msg.sdp) {
      try {
        await this.pc.setRemoteDescription(msg.sdp);
        UI.diag({ sdp: msg.sdp.type === 'offer' ? 'offer получен' : 'answer получен' });
        for (const c of this.pendingIce) {
          try { await this.pc.addIceCandidate(c); } catch (e) {}
        }
        this.pendingIce = [];
        if (msg.sdp.type === 'offer') {
          await this.pc.setLocalDescription(await this.pc.createAnswer());
          this.send({ type: 'sdp', sdp: this.pc.localDescription.toJSON() });
        }
      } catch (e) { UI.diag({ sdp: 'ошибка SDP' }); }
      return;
    }
    if (msg.type === 'ice' && msg.candidate) {
      if (this.pc.remoteDescription) {
        try { await this.pc.addIceCandidate(msg.candidate); } catch (e) {}
      } else {
        this.pendingIce.push(msg.candidate);
      }
    }
  },

  setupPeer() {
    const policy = Settings.relayOnly && this.hasTurn ? 'relay' : 'all';
    this.pc = new RTCPeerConnection({ iceServers: this.iceServers, iceTransportPolicy: policy });
    this.pc.onicecandidate = (e) => {
      if (e.candidate) this.send({ type: 'ice', candidate: e.candidate.toJSON() });
    };
    this.pc.oniceconnectionstatechange = () => {
      UI.diag({ ice: this.pc.iceConnectionState });
      if (this.pc.iceConnectionState === 'failed') this.scheduleRestart();
    };
    this.pc.onconnectionstatechange = () => {
      UI.connState(this.pc.connectionState);
      if (this.pc.connectionState === 'failed') this.scheduleRestart();
    };
    if (this.mode === 'host') {
      this.bindChannel(this.pc.createDataChannel('0byte', { ordered: true }));
    } else {
      this.pc.ondatachannel = (e) => this.bindChannel(e.channel);
    }
  },

  scheduleRestart() {
    if (this.closedByUser) return;
    clearTimeout(this.restartTimer);
    const dcOpen = this.dc && this.dc.readyState === 'open';
    const delay = dcOpen ? 3000 : 700;
    this.restartTimer = setTimeout(() => {
      if (this.closedByUser) return;
      if (this.dc && this.dc.readyState === 'open') return;
      this.restartPeer();
    }, delay);
  },

  restartPeer() {
    if (this.closedByUser) return;
    Transfer.abortAll();
    this.pendingIce = [];
    if (this.dc) {
      this.dc.onopen = this.dc.onclose = this.dc.onmessage = null;
      try { this.dc.close(); } catch (e) {}
      this.dc = null;
    }
    if (this.pc) {
      this.pc.onicecandidate = this.pc.oniceconnectionstatechange = this.pc.onconnectionstatechange = this.pc.ondatachannel = null;
      try { this.pc.close(); } catch (e) {}
      this.pc = null;
    }
    this.setupPeer();
    if (this.security === 'secret') this.restartKx();
    if (this.mode === 'guest') this.send({ type: 'hello' });
  },

  bindChannel(dc) {
    this.dc = dc;
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = 1048576;

    dc.onopen = async () => {
      Transfer.attach(dc);
      if (this.security === 'secret') {
        try { await this.kxReady; }
        catch (e) { UI.fatal('Не удалось согласовать ключи'); return; }
        let words = [];
        try {
          if (!this.appSharedSecret) throw new Error('no shared secret');
          const localFp = CryptoSystem.fingerprint(this.pc.localDescription.sdp);
          const remoteFp = CryptoSystem.fingerprint(this.pc.remoteDescription.sdp);
          words = await CryptoSystem.sasFromSecret(this.appSharedSecret, localFp, remoteFp);
        } catch (e) { UI.fatal('Не удалось вычислить код сессии'); return; }
        this.sasWords = words;
        this.verified = false;
        UI.showScreen('chat');
        UI.showVerify(words, false);
      } else {
        let words = [];
        try {
          words = await CryptoSystem.sas(this.pc.localDescription.sdp, this.pc.remoteDescription.sdp);
        } catch (e) {}
        this.sasWords = words;
        this.verified = false;
        UI.showScreen('chat');
        UI.showVerify(words, true);
      }
    };

    dc.onclose = () => {
      this.verified = false;
      UI.disconnected();
      if (!this.closedByUser) this.scheduleRestart();
    };
    dc.onmessage = (e) => Router.route(e.data);
  },

  sendProfile() { return this._sendApp({ type: 'profile', name: Settings.displayName }); },
  sendText(text) { return this._sendApp({ type: 'msg', text, ts: Date.now() }); },
  sendTyping() { return this._sendApp({ type: 'typing' }); },

  close() {
    this.generation += 1;
    this.closedByUser = true;
    clearTimeout(this.restartTimer);
    Net.reset();
    if (this.dc) {
      this.dc.onopen = this.dc.onclose = this.dc.onmessage = null;
      try { this.dc.close(); } catch (e) {}
    }
    if (this.pc) {
      this.pc.onicecandidate = this.pc.oniceconnectionstatechange = this.pc.onconnectionstatechange = this.pc.ondatachannel = null;
      try { this.pc.close(); } catch (e) {}
    }
    this.dc = null; this.pc = null;
    this.pendingIce = [];
    this.mode = null; this.key = null; this.roomId = null;
    this.appKey = null; this.appSharedSecret = null;
    this.myKp = null; this.myAlg = null;
    this.verified = false; this.sasWords = [];
    this.kxReady = null; this.kxResolve = null;
    this.resetSignalCounters();
    this.resetAppCounters();
    this.signalQueue = Promise.resolve();
    this.appQueue = Promise.resolve();
    history.replaceState(null, '', location.pathname);
  }
};

const Router = {
  async route(data) {
    if (data instanceof ArrayBuffer) { await Transfer.onChunk(data); return; }
    if (typeof data !== 'string') return;
    let m;
    try { m = JSON.parse(data); } catch (e) { return; }

    if (m.type === 'enc') {
      if (Session.security !== 'secret' || !Session.appKey) return;
      let plain;
      try {
        plain = await CryptoSystem.open(Session.appKey, m, Session.inAppMaxN);
      } catch (e) { return; }
      if (m.n > Session.inAppMaxN) Session.inAppMaxN = m.n;
      return this.handle(plain);
    }

    if (Session.security === 'fast') return this.handle(m);
  },

  handle(m) {
    if (!m || typeof m !== 'object') return;
    if (m.type === 'msg') {
      UI.addMessage({ mine: false, text: String(m.text || '').slice(0, 16000), ts: Number(m.ts) || Date.now() });
    } else if (m.type === 'typing') {
      UI.peerTyping();
    } else if (m.type === 'profile') {
      UI.setPeerName(String(m.name || '').slice(0, 40));
    } else if (m.type === 'file-meta') {
      Transfer.onMeta(m);
    } else if (m.type === 'file-done') {
      Transfer.onDone(m.id);
    } else if (m.type === 'file-cancel') {
      Transfer.onCancel(m.id);
    }
  }
};
