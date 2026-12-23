// Independent audio clock. Schedule uneven firing intervals in crank revolutions,
// preserving every ringing pulse across throttle changes and dropped video frames.
class ExhaustEngine extends AudioWorkletProcessor {
  constructor({ processorOptions: { bank, preview, previewDuration, neo, idleRPM, starter } }) {
    super()
    this.bank = bank
    this.idle = idleRPM
    this.report = 0
    this.blend = 0
    this.preview = preview
    // A single room gesture plays one uninterrupted take through the release.
    if (preview === 'rev' && previewDuration && starter.recording?.roomRevStart != null) {
      this.roomRevStart = starter.recording.roomRevStart
      this.roomRevDuration = previewDuration
    }
    this.split = neo ? 0.418 : 0.4375
    this.time = 0
    this.since = 0
    this.starter = starter
    this.starting = preview === 'start' || preview === 'ride'
    this.idlePos = this.starting ? 0 : starter.recording?.idleStart
    this.roadMix = 0
    this.release = 0
    this.rpm = this.starting ? 0 : this.idle
    this.fires = this.starting ? 0 : 4
    this.gas = 0
    this.phase = 0
    this.cylinder = 0
    this.ring = new Float32Array(32768)
    this.head = 0
    this.air = 0
    this.hiss = 0
    this.puff = 0
    this.lastGas = 0
    this.fade = 1
    this.off = false
    this.port.onmessage = ({ data }) => {
      if (data === 'stop') this.off = true
      else if (typeof data === 'number') this.gas = data
      else {
        this.preview = data
        this.since = 0
      }
    }
  }

  fire(load, strength) {
    this.puff = .65 + Math.random() * .35
    const speed = (16000 / sampleRate) * (0.94 + Math.random() * .12 + .22 * load)
    const index = (this.cylinder * 2 + (Math.random() < .5 ? 0 : 1)) * 2048
    const a = index
    const b = index + 8192
    const mix = Math.sqrt(load)
    const amp = (this.cylinder ? .77 : 1.1) * (.79 + Math.random() * .42) *
      strength * (2.04 + 1.38 * load) * Math.sqrt(this.idle / Math.max(this.idle, this.rpm))
    const bank = this.bank
    for (let x = 0, i = this.head; x < 2047; x += speed, i = (i + 1) & 32767) {
      const j = x | 0, f = x - j
      const low = bank[a+j] + (bank[a+j+1] - bank[a+j]) * f
      const high = bank[b+j] + (bank[b+j+1] - bank[b+j]) * f
      this.ring[i] += amp * (low + (high - low) * mix)
    }
    this.cylinder ^= 1
    this.phase += (this.cylinder ? this.split : 1 - this.split) *
      (1 + (Math.random() - .5) * (.113 - .091 * load))
  }

  readPCM(seconds) {
    const x = seconds * this.starter.recording.rate
    const j = Math.floor(x)
    // The final crossfade can reach the last PCM frame between sample clocks.
    if (j === this.bank.length - 1) return this.bank[j]
    return this.bank[j] + (this.bank[j + 1] - this.bank[j]) * (x - j)
  }

  loopPCM(pos, start, end, overlap) {
    const a = this.readPCM(pos)
    const offset = pos - (end - overlap)
    if (offset <= 0) return a
    const angle = offset / overlap * Math.PI / 2
    return a * Math.cos(angle) + this.readPCM(start + offset) * Math.sin(angle)
  }

  // Follow the tach so a quick twist still passes through the stationary rev.
  roadSample(rev, dt) {
    const { roadStart, roadLoop, roadEnd, pullStart, pullLoop, pullEnd, directRide } = this.starter.recording
    const load = (this.rpm - this.idle) / (6380 - this.idle)
    const x = Math.min(1, Math.max(0, (load - .35) / .45))
    this.roadMix = directRide ? Math.min(1, load / .5) : x * x * (3 - 2 * x)
    if (this.roadMix < .0002) {
      this.roadMix = 0
      this.pullPos = undefined
      this.roadPos = undefined
      return rev
    }
    this.roadPos ??= roadStart
    const overlap = directRide ? .45 : .13
    let road = this.loopPCM(this.roadPos, roadLoop, roadEnd, overlap)
    this.roadPos += dt * (directRide ? .89 + .54 * load : .72 + .38 * load)
    if (this.roadPos >= roadEnd) this.roadPos -= roadEnd - roadLoop - overlap
    // Reserve the hard roll-on for deep throttle, even after a long cruise.
    if (pullStart != null && load > .68) {
      this.pullPos ??= pullStart
      const pull = this.loopPCM(this.pullPos, pullLoop, pullEnd, .13)
      this.pullPos += dt * (.84 + .16 * load)
      if (this.pullPos >= pullEnd) this.pullPos -= pullEnd - pullLoop - .13
      const mix = Math.min(1, (load - .68) / .16) * Math.PI / 2
      road = road * Math.cos(mix) + pull * Math.sin(mix)
    } else this.pullPos = undefined
    const angle = this.roadMix * Math.PI / 2
    return rev * Math.cos(angle) + road * Math.sin(angle)
  }

  // Keep the recorded ignition and idle running underneath throttle changes.
  recordedSample(gas, age, dt) {
    if (this.roomRevStart != null) {
      if (this.time >= this.roomRevDuration) return 0
      return .86 * this.readPCM(this.roomRevStart + this.time)
    }
    const { idleStart, idleEnd, revStart, holdStart, holdEnd } = this.starter.recording
    if (age < 0) {
      this.rpm = 240 * Math.min(1, this.time * 18)
      gas = 0
    } else {
      const target = this.idle + gas * (6380 - this.idle)
      this.rpm += (target - this.rpm) * dt * (target > this.rpm ? 8 : 5)
    }
    const idle = this.loopPCM(this.idlePos, idleStart, idleEnd, .24)
    this.idlePos += dt
    if (this.idlePos >= idleEnd) this.idlePos -= idleEnd - idleStart - .24

    // The Fat Boy uses one continuous road take even at light throttle.
    // Keep the stationary blip exclusively for the neutral preview.
    if (this.preview === 'ride' && this.starter.recording.directRide) {
      const sound = this.roadSample(idle, dt)
      return Math.max(-.89, Math.min(.89, .86 * sound))
    }

    if (gas > 0 && !this.blend) {
      this.revPos = revStart
      this.release = 0
    }
    const level = Math.sqrt(gas)
    this.blend += Math.max(-dt / .32, Math.min(dt / .09, level - this.blend))
    if (!this.blend) return idle * .86
    // Keep the loop cursor valid even on rapid release and re-application.
    let rev = this.loopPCM(this.revPos, holdStart, holdEnd, .075)
    this.revPos += dt * (.82 + .42 * gas)
    if (this.revPos >= holdEnd) this.revPos -= holdEnd - holdStart - .075
    if (gas > 0) this.release = Math.max(0, this.release - dt / .05)
    else {
      if (!this.release) this.tailPos = holdEnd
      this.release = Math.min(1, this.release + dt / .06)
    }
    if (this.release) {
      rev += (this.readPCM(this.tailPos) - rev) * this.release
      this.tailPos = Math.min(this.tailPos + dt, holdEnd + .8)
    }
    if (this.preview === 'ride') rev = this.roadSample(rev, dt)
    const angle = this.blend * Math.PI / 2
    return Math.max(-.89, Math.min(.89, .86 * (idle * Math.cos(angle) + rev * Math.sin(angle))))
  }

  process(_, outputs) {
    const out = outputs[0][0]
    const dt = 1 / sampleRate
    const { seconds, strokes, depth, flare, recordedTail = 0 } = this.starter
    for (let i = 0; i < out.length; i++) {
      const t = this.time
      const age = this.starting ? t - seconds : 1
      const gas = this.preview === 'rev' ? (this.since > .22 && this.since < 1.55 ? .72 : 0) : this.gas
      if (this.off || (this.preview !== 'ride' && this.since > 3.6)) {
        this.fade = Math.max(0, this.fade - dt / (this.off ? .045 : .28))
      } else if (this.fade < 1) this.fade = Math.min(1, this.fade + dt / .045)
      if (this.starter.recording) {
        out[i] = this.recordedSample(gas, age, dt) * this.fade
        this.time += dt
        this.since += dt
        continue
      }
      let motor = 0
      if (age < 0) {
        // Compression briefly arrests the starter. Its sound and the tach
        // share the same clock, independent of preview button changes.
        const cycle = t / seconds * strokes
        const drag = Math.sin(Math.PI * cycle) ** 6
        this.rpm = Math.min(1, t * 28) * (60 * strokes / seconds) * (1 - depth * drag)
      }
      if (age < recordedTail) {
        // Fixed 1x transport, including the first firing pulses. Never apply
        // throttle-driven pitch to the starter or restart a media element.
        const x = t * 16000
        const j = 16384 + Math.floor(x)
        const a = this.bank[j] || 0
        motor = a + ((this.bank[j+1] || 0) - a) * (x % 1)
      }
      // The first weak exhaust beat overlaps the last compression. Leave
      // room for the next cylinder to catch before the short RPM flare.
      if (age >= -.065) {
        const pulling = age >= .08 * depth
        if (age >= 0) {
          const target = pulling ? this.idle + gas * (6380 - this.idle) +
            flare * Math.max(0, 1 - age / .55) + 25 * Math.sin(9 * t) : 305
          this.rpm += (target - this.rpm) * dt * (target > this.rpm ? 8 : 5)
        }
        if (this.phase <= 0) {
          const load = Math.max(0, Math.min(1, (this.rpm - this.idle) / (6380 - this.idle)))
          const strength = this.fires === 0 ? 1 - .63 * depth :
            this.fires === 1 ? 1.48 : this.fires === 2 ? .86 : 1
          this.fire(load, strength)
          if (!this.fires) this.phase *= .47
          if (this.fires < 4) this.fires++
        }
        this.phase -= this.rpm * dt / 120
      }
      const load = Math.max(0, Math.min(1, (this.rpm - this.idle) / (6380 - this.idle)))
      // Air and mechanical noise rise on compression and throttle transients.
      const white = Math.random() * 2 - 1
      this.hiss += (white - this.hiss) * (9000 * dt)
      this.air += (this.hiss - this.air) * (2300 * dt)
      this.puff *= 1 - 64 * dt
      this.lastGas += (gas - this.lastGas) * 4 * dt
      const transient = Math.abs(gas - this.lastGas)
      const breath = (this.hiss - this.air) * (.009 + .019 * this.puff + .035 * transient + .012 * load)
      const pressure = this.ring[this.head] * (1 + .38 * transient)
      let sound
      if (recordedTail && age < recordedTail) {
        // Keep the original firing onset, then hand over to the already
        // running engine. A throttle blip can shorten but never reverse the fade.
        const normal = (age - .06) / (recordedTail - .06)
        const accelerated = age > 0 && gas > 0 ? this.blend + dt / .12 : 0
        this.blend = Math.min(1, Math.max(this.blend, normal, accelerated))
        const angle = this.blend * Math.PI * .5
        sound = motor * Math.cos(angle) + Math.tanh(pressure + breath) * Math.sin(angle)
      } else sound = Math.tanh(pressure + motor + breath)
      out[i] = sound * this.fade * .9
      this.ring[this.head] = 0
      this.head = (this.head + 1) & 32767
      this.time += dt
      this.since += dt
    }
    if (!this.fade) this.port.postMessage('done')
    else if (this.preview === 'ride' && this.time >= this.report) {
      this.report = this.time + .04
      this.port.postMessage(this.rpm)
    }
    return this.fade > 0
  }
}
registerProcessor('exhaust-engine', ExhaustEngine)
