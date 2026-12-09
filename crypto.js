const WORD_LIST = [
  'Альфа','Браво','Чарли','Дельта','Эхо','Фокстрот','Гольф','Отель',
  'Индия','Джульет','Кило','Лима','Майк','Ноябрь','Оскар','Папа',
  'Квебек','Ромео','Сьерра','Танго','Юниформ','Виктор','Виски','Рентген',
  'Янки','Зулу','Красный','Синий','Зелёный','Жёлтый','Оранжевый','Пурпурный',
  'Серебряный','Золотой','Кристальный','Алмазный','Рубиновый','Изумрудный','Сапфировый',
  'Нефритовый','Ониксовый','Янтарный','Коралловый','Лазурный','Фиолетовый','Малиновый','Индиго',
  'Бирюзовый','Магентовый','Оливковый','Бордовый'
];

class CryptoSystem {
  static encoder = new TextEncoder();
  static decoder = new TextDecoder();
  static REPLAY_WINDOW = 120000;

  static randomBytes(n) { return crypto.getRandomValues(new Uint8Array(n)); }

  static b64encode(buf) {
    const u = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    let s = '';
    for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]);
    return btoa(s).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  }

  static b64decode(str) {
    const s = String(str).replaceAll('-', '+').replaceAll('_', '/');
    const pad = s.length % 4 ? '='.repeat(4 - (s.length % 4)) : '';
    return Uint8Array.from(atob(s + pad), c => c.charCodeAt(0));
  }

  static concat(a, b) {
    const r = new Uint8Array(a.length + b.length);
    r.set(a); r.set(b, a.length);
    return r;
  }

  static async sha256(bytes) {
    return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  }

  static async deriveRoom(secret) {
    const roomHash = await this.sha256(this.concat(this.encoder.encode('0byte-room|'), secret));
    const roomId = Array.from(roomHash.slice(0, 16), b => b.toString(16).padStart(2, '0')).join('');
    const keyRaw = await this.sha256(this.concat(this.encoder.encode('0byte-signal|'), secret));
    const key = await crypto.subtle.importKey('raw', keyRaw, 'AES-GCM', false, ['encrypt', 'decrypt']);
    return { roomId, key };
  }

  static async seal(key, obj, seq) {
    if (typeof seq !== 'number' || !Number.isFinite(seq) || seq < 1) throw new Error('bad seq');
    const iv = this.randomBytes(12);
    const ts = Date.now();
    const aad = this.encoder.encode('t:' + ts + '|n:' + seq);
    const ct = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: aad }, key, this.encoder.encode(JSON.stringify(obj))
    );
    return { i: this.b64encode(iv), c: this.b64encode(ct), t: ts, n: seq };
  }

  static async open(key, envelope, minN) {
    if (!envelope || typeof envelope !== 'object') throw new Error('bad envelope');
    if (typeof envelope.t !== 'number' || !Number.isFinite(envelope.t)) throw new Error('bad timestamp');
    if (typeof envelope.n !== 'number' || !Number.isFinite(envelope.n)) throw new Error('bad counter');
    if (typeof envelope.i !== 'string' || typeof envelope.c !== 'string') throw new Error('bad payload');
    if (Math.abs(Date.now() - envelope.t) > this.REPLAY_WINDOW) throw new Error('expired');
    if (envelope.n <= (minN || 0)) throw new Error('replay');
    const aad = this.encoder.encode('t:' + envelope.t + '|n:' + envelope.n);
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: this.b64decode(envelope.i), additionalData: aad },
      key, this.b64decode(envelope.c)
    );
    return JSON.parse(this.decoder.decode(pt));
  }

  static fingerprint(sdp) {
    const m = String(sdp).match(/a=fingerprint:sha-256 (\S+)/i);
    return m ? m[1].replaceAll(':', '').toLowerCase() : '';
  }

  static async sas(localSdp, remoteSdp) {
    const pair = [this.fingerprint(localSdp), this.fingerprint(remoteSdp)].sort().join('|');
    const h = await this.sha256(this.encoder.encode(pair));
    return Array.from(h.slice(0, 4), b => WORD_LIST[b % WORD_LIST.length]);
  }

  static async generateKeyPair() {
    try {
      const kp = await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits']);
      return { kp, alg: 'X25519' };
    } catch (e) {
      const kp = await crypto.subtle.generateKey(
        { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']
      );
      return { kp, alg: 'ECDH' };
    }
  }

  static async exportPublicKey(kp) {
    return new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  }

  static async importPublicKey(alg, raw) {
    if (alg === 'X25519') {
      return crypto.subtle.importKey('raw', raw, { name: 'X25519' }, false, []);
    }
    return crypto.subtle.importKey('raw', raw, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  }

  static async deriveShared(privateKey, publicKey) {
    const algo = privateKey.algorithm.name;
    const bits = await crypto.subtle.deriveBits({ name: algo, public: publicKey }, privateKey, 256);
    return new Uint8Array(bits);
  }

  static async hkdf(secret, salt, info, length = 256) {
    const ikm = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: this.encoder.encode(salt), info: this.encoder.encode(info) },
      ikm, length
    );
    return new Uint8Array(bits);
  }

  static async deriveAppKey(sharedSecret) {
    const raw = await this.hkdf(sharedSecret, '0byte-app-salt-v1', 'encryption', 256);
    return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
  }

  static async sasFromSecret(sharedSecret, fpA, fpB) {
    const fps = [fpA || '', fpB || ''].sort().join('|');
    const input = this.concat(sharedSecret, this.encoder.encode(fps));
    const h = await this.sha256(input);
    return Array.from(h.slice(0, 4), b => WORD_LIST[b % WORD_LIST.length]);
  }
}
