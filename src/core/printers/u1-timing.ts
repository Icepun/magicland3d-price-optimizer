// Aynı profilin kaynak ve seçili yollarını aynı ölçekte karşılaştır. Makineye
// özgü ivme ve köşe yavaşlamalarının ortalama etkisini kaynak süreden al.
// Kafa değişimi ve G4 beklemeleri bu ölçeklemeye katılmaz.
export class U1Clock {
  motion = 0;
  fixed = 0;
  private x = NaN;
  private y = NaN;
  private z = 0;
  private feed = 0;
  private relative = false;

  constructor(readonly changeSec: number) {}

  read(text: string, mark?: (offset: number) => void) {
    const rows = /^(?:G[01234]|G9[01]|T\d+)\b[^;\n]*/gm;
    let next = this.motion + this.fixed + 4;
    for (let m; (m = rows.exec(text));) {
      const line = m[0].trimEnd();
      if (line.startsWith("T")) this.fixed += this.changeSec;
      else if (line === "G90" || line === "G91") this.relative = line === "G91";
      else if (line.startsWith("G4 ")) {
        this.fixed += (arg(line, "P") ?? 0) / 1000 + (arg(line, "S") ?? 0);
      } else {
        this.feed = arg(line, "F") ?? this.feed;
        const x = axis(this.x, arg(line, "X"), this.relative);
        const y = axis(this.y, arg(line, "Y"), this.relative);
        const z = axis(this.z, arg(line, "Z"), this.relative);
        // Snapmaker Orca'nın P1 Z kaldırma yayı tam turdur.
        const xy = /^G[23] /.test(line) && line.includes(" P1")
          ? 2 * Math.PI * Math.hypot(arg(line, "I") ?? 0, arg(line, "J") ?? 0)
          : Math.hypot(x - this.x, y - this.y);
        const distance = Math.hypot(xy, z - this.z) || Math.abs(arg(line, "E") ?? 0);
        if (this.feed > 0) this.motion += distance * 60 / this.feed;
        this.x = x;
        this.y = y;
        this.z = z;
      }
      if (mark && this.motion + this.fixed >= next) {
        const end = text.indexOf("\n", rows.lastIndex);
        if (end >= 0) mark(end + 1);
        next = this.motion + this.fixed + 4;
      }
    }
  }
}

function arg(line: string, key: string) {
  const i = line.indexOf(" " + key);
  return i < 0 ? undefined : parseFloat(line.slice(i + 2));
}

function axis(previous: number, value: number | undefined, relative: boolean) {
  return value === undefined ? previous : relative ? previous + value : value;
}

export class U1Progress {
  private readonly selected: U1Clock;
  private readonly marks: { chunk: number; offset: number; motion: number; fixed: number }[] = [];

  constructor(private readonly original: U1Clock) {
    this.selected = new U1Clock(original.changeSec);
  }

  record(chunk: number, text: string) {
    const clock = this.selected;
    const add = (offset: number) => {
      this.marks.push({ chunk, offset, motion: clock.motion, fixed: clock.fixed });
    };
    clock.read(text, add);
    if (this.marks.at(-1)?.chunk !== chunk || this.marks.at(-1)?.offset !== text.length) add(text.length);
  }

  // Yalnız metaveri ve M73 ekle. Fiziksel hareket komutları değişmez.
  apply(chunks: Buffer[], originalSec: number | null) {
    if (!originalSec || !this.original.motion) return null;
    const scale = (originalSec - this.original.fixed) / this.original.motion;
    const total = this.selected.motion * scale + this.selected.fixed;
    // Eksik profil veya süreyle çelişen hareketlerde ölçülen ilerlemeye bırak.
    if (!(scale >= 0.8 && scale <= 3 && Number.isFinite(total) && total > 0)) return null;
    const header = chunks[0].toString("utf8");
    if (!/^M73 P0$/m.test(header)) return null;
    chunks[0] = Buffer.from(header.replace(/^M73 P0$/m, "M73 P0 R" + Math.ceil(total / 60)));
    let prevP = 0, prevR = Math.ceil(total / 60), current = -1, start = 0, text = "", modified = "";
    const flush = () => {
      if (current >= 0) chunks[current] = Buffer.from(modified + text.slice(start));
    };
    for (const { chunk, offset, motion, fixed } of this.marks) {
      const elapsed = motion * scale + fixed;
      const p = Math.min(99, Math.floor(100 * elapsed / total));
      const r = Math.max(1, Math.ceil((total - elapsed) / 60));
      if ((p === prevP && r === prevR) || elapsed >= total) continue;
      if (current !== chunk) {
        flush();
        current = chunk;
        text = chunks[chunk].toString("utf8");
        start = 0;
        modified = "";
      }
      modified += text.slice(start, offset) + "M73 P" + p + " R" + r + "\n";
      start = offset;
      prevP = p;
      prevR = r;
    }
    flush();
    return Math.ceil(total);
  }
}
