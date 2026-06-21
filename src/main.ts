import { CRTRenderer } from './renderer';
import { AudioManager } from './audio';
import { KnobController, type KnobParam } from './knobs';
import {
  findBestSignalMatch,
  getSignalColor,
  WeatherSystem,
  lerp,
  type SignalMatch
} from './signal';
import type { Signal, SignalsData, TunerState, WeatherOffset } from './types';

function rgbToHex(r: number, g: number, b: number): string {
  const toHex = (n: number) => Math.max(0, Math.min(255, Math.round(n * 255))).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function rgbToCssString(r: number, g: number, b: number): string {
  return `rgb(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)})`;
}

function mixColorWithBlack(color: [number, number, number], factor: number): [number, number, number] {
  const t = Math.max(0, Math.min(1, factor));
  return [
    color[0] * t,
    color[1] * t,
    color[2] * t
  ];
}

function getSignalBaseColor(signal: Signal): [number, number, number] {
  return getSignalColor(signal, 1.0);
}

class Game {
  private renderer: CRTRenderer | null = null;
  private audioManager: AudioManager;
  private knobController: KnobController | null = null;
  private weatherSystem: WeatherSystem | null = null;

  private signals: Signal[] = [];
  private tuner: TunerState = { vhf: 100, uhf: 400, antenna: 180 };
  private weatherOffset: WeatherOffset = { vhfShift: 0, uhfShift: 0, antennaShift: 0 };
  private currentMatch: SignalMatch = { signal: null, strength: 0, vhfMatch: 0, uhfMatch: 0, antennaMatch: 0 };

  private smoothedStrength: number = 0;
  private smoothedDistortion: number = 1;
  private smoothedStatic: number = 1;
  private smoothedVhsTint: number = 0;
  private smoothedSignalColor: [number, number, number] = [0.08, 0.08, 0.1];

  private foundSignals: Set<string> = new Set();
  private signalOverlayActive: boolean = false;
  private binaryStream: string = '';
  private binaryTimer: number = 0;

  private elements: {
    signalFill: HTMLElement;
    signalOverlay: HTMLElement;
    signalName: HTMLElement;
    signalDescription: HTMLElement;
    binaryStream: HTMLElement;
    foundCount: HTMLElement;
    audioToggle: HTMLButtonElement;
    analyzerStatus: HTMLElement;
    channelList: HTMLElement;
    currentColorPreview: HTMLElement;
    currentChannelName: HTMLElement;
    currentStrength: HTMLElement;
    currentRGB: HTMLElement;
    currentHEX: HTMLElement;
    screenPalette: HTMLElement;
    strengthGradient: HTMLElement;
    gradientMarker: HTMLElement;
    vhfBreakdown: HTMLElement;
    uhfBreakdown: HTMLElement;
    antennaBreakdown: HTMLElement;
    vhfValueDisplay: HTMLElement;
    uhfValueDisplay: HTMLElement;
    antennaValueDisplay: HTMLElement;
  };

  constructor() {
    this.audioManager = new AudioManager();
    this.elements = this.getElements();
  }

  private getElements() {
    const get = (id: string): HTMLElement => {
      const el = document.getElementById(id);
      if (!el) throw new Error(`Element not found: ${id}`);
      return el;
    };

    return {
      signalFill: get('signalFill'),
      signalOverlay: get('signalOverlay'),
      signalName: get('signalOverlay').querySelector('.signal-name') as HTMLElement,
      signalDescription: get('signalOverlay').querySelector('.signal-description') as HTMLElement,
      binaryStream: get('signalOverlay').querySelector('.binary-stream') as HTMLElement,
      foundCount: get('foundCount'),
      audioToggle: get('audioToggle') as HTMLButtonElement,
      analyzerStatus: get('analyzerStatus'),
      channelList: get('channelList'),
      currentColorPreview: get('currentColorPreview'),
      currentChannelName: get('currentChannelName'),
      currentStrength: get('currentStrength'),
      currentRGB: get('currentRGB'),
      currentHEX: get('currentHEX'),
      screenPalette: get('screenPalette'),
      strengthGradient: get('strengthGradient'),
      gradientMarker: get('gradientMarker'),
      vhfBreakdown: get('vhfBreakdown'),
      uhfBreakdown: get('uhfBreakdown'),
      antennaBreakdown: get('antennaBreakdown'),
      vhfValueDisplay: get('vhfValueDisplay'),
      uhfValueDisplay: get('uhfValueDisplay'),
      antennaValueDisplay: get('antennaValueDisplay')
    };
  }

  async init(): Promise<void> {
    try {
      const signalsData = await this.loadSignals();
      this.signals = signalsData.signals;
      this.weatherSystem = new WeatherSystem(signalsData.weatherConfig);
      this.initColorAnalyzer();
    } catch (e) {
      console.error('Failed to load signals:', e);
      return;
    }

    const canvas = document.getElementById('glCanvas') as HTMLCanvasElement;
    this.renderer = new CRTRenderer(canvas);

    this.knobController = new KnobController([
      {
        param: 'vhf',
        element: document.getElementById('vhfKnob')!,
        valueElement: document.getElementById('vhfValue')!,
        min: 0,
        max: 250,
        initialValue: 100,
        sensitivity: 0.8
      },
      {
        param: 'uhf',
        element: document.getElementById('uhfKnob')!,
        valueElement: document.getElementById('uhfValue')!,
        min: 100,
        max: 800,
        initialValue: 400,
        sensitivity: 1.2
      },
      {
        param: 'antenna',
        element: document.getElementById('antennaKnob')!,
        valueElement: document.getElementById('antennaValue')!,
        min: 0,
        max: 360,
        initialValue: 180,
        sensitivity: 1.5
      }
    ], (param: KnobParam, value: number) => {
      this.tuner[param] = value;
    });

    this.elements.audioToggle.addEventListener('click', async () => {
      if (!this.audioManager['isInitialized']) {
        await this.audioManager.init();
      }
      this.audioManager.resume();
      const enabled = this.audioManager.toggle();
      this.elements.audioToggle.classList.toggle('active', enabled);
    });

    window.addEventListener('resize', () => {
      this.renderer?.resize();
    });

    void this.knobController;

    this.animate();
  }

  private async loadSignals(): Promise<SignalsData> {
    const response = await fetch('/signals.json');
    if (!response.ok) throw new Error('Failed to load signals');
    return response.json();
  }

  private updateSignalMatch(): void {
    this.currentMatch = findBestSignalMatch(this.tuner, this.signals, this.weatherOffset);
  }

  private updateSmoothing(): void {
    const targetStrength = this.currentMatch.strength;
    this.smoothedStrength = lerp(this.smoothedStrength, targetStrength, 0.12);

    const targetDistortion = 1 - this.smoothedStrength * 0.85;
    this.smoothedDistortion = lerp(this.smoothedDistortion, targetDistortion, 0.1);

    const targetStatic = 1 - this.smoothedStrength * 0.7;
    this.smoothedStatic = lerp(this.smoothedStatic, targetStatic, 0.15);

    const targetVhsTint = this.smoothedStrength > 0.4 ? this.smoothedStrength : 0;
    this.smoothedVhsTint = lerp(this.smoothedVhsTint, targetVhsTint, 0.08);

    const targetColor = getSignalColor(this.currentMatch.signal, this.smoothedStrength);
    this.smoothedSignalColor = [
      lerp(this.smoothedSignalColor[0], targetColor[0], 0.1),
      lerp(this.smoothedSignalColor[1], targetColor[1], 0.1),
      lerp(this.smoothedSignalColor[2], targetColor[2], 0.1)
    ];
  }

  private updateUI(): void {
    const fillPercent = Math.min(100, this.smoothedStrength * 100);
    this.elements.signalFill.style.width = `${fillPercent.toFixed(1)}%`;

    const shouldShowOverlay = this.smoothedStrength > 0.7;
    if (shouldShowOverlay !== this.signalOverlayActive) {
      this.signalOverlayActive = shouldShowOverlay;
      this.elements.signalOverlay.classList.toggle('active', shouldShowOverlay);

      if (shouldShowOverlay && this.currentMatch.signal) {
        const signal = this.currentMatch.signal;
        this.elements.signalName.textContent = signal.name;
        this.elements.signalDescription.textContent = signal.description;
        this.binaryStream = signal.fragmentPath;

        if (!this.foundSignals.has(signal.id)) {
          this.foundSignals.add(signal.id);
          this.elements.foundCount.textContent = `Signals found: ${this.foundSignals.size} / ${this.signals.length}`;
        }
      }
    }

    this.binaryTimer += 1;
    if (this.binaryTimer > 3 && this.signalOverlayActive) {
      this.binaryTimer = 0;
      const len = this.binaryStream.length;
      const extra = Math.floor(Math.random() * 12) + 4;
      let display = this.binaryStream;
      for (let i = 0; i < extra; i++) {
        display += Math.random() > 0.5 ? '1' : '0';
      }
      this.elements.binaryStream.textContent = display.substring(0, Math.min(len + extra, 80));
    }

    this.updateColorAnalyzer();
  }

  private initColorAnalyzer(): void {
    const listEl = this.elements.channelList;
    listEl.innerHTML = '';
    for (const signal of this.signals) {
      const baseColor = getSignalBaseColor(signal);
      const colorCss = rgbToCssString(baseColor[0], baseColor[1], baseColor[2]);

      const item = document.createElement('div');
      item.className = 'channel-item';
      item.dataset.signalId = signal.id;

      item.innerHTML = `
        <div class="channel-color" style="background-color: ${colorCss}; box-shadow: 0 0 6px ${colorCss}40;"></div>
        <div class="channel-info">
          <div class="channel-name">${signal.name}</div>
          <div class="channel-id">${signal.id.toUpperCase()}</div>
        </div>
        <div class="channel-strength" data-strength>0%</div>
      `;
      listEl.appendChild(item);
    }

    const paletteEl = this.elements.screenPalette;
    paletteEl.innerHTML = '';
    for (let i = 0; i < 32; i++) {
      const cell = document.createElement('div');
      cell.className = 'palette-cell';
      cell.dataset.index = String(i);
      paletteEl.appendChild(cell);
    }

    this.updateGradientBar();
  }

  private updateGradientBar(): void {
    const signal = this.currentMatch.signal;
    const baseColor = signal ? getSignalBaseColor(signal) : [0.08, 0.08, 0.1] as [number, number, number];

    const stops: string[] = [];
    const steps = 20;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const c = mixColorWithBlack(baseColor, t);
      stops.push(`${rgbToCssString(c[0], c[1], c[2])} ${(t * 100).toFixed(1)}%`);
    }

    this.elements.strengthGradient.style.background = `linear-gradient(to right, ${stops.join(', ')})`;
  }

  private updateColorAnalyzer(): void {
    const color = this.smoothedSignalColor;
    const strength = this.smoothedStrength;
    const signal = this.currentMatch.signal;

    if (strength > 0.1) {
      this.elements.analyzerStatus.textContent = 'ACTIVE';
      this.elements.analyzerStatus.classList.add('active');
    } else {
      this.elements.analyzerStatus.textContent = 'SCANNING';
      this.elements.analyzerStatus.classList.remove('active');
    }

    this.elements.currentColorPreview.style.backgroundColor = rgbToCssString(color[0], color[1], color[2]);
    this.elements.currentColorPreview.style.boxShadow = `0 0 25px ${rgbToCssString(color[0], color[1], color[2])}60, inset 0 0 20px rgba(0, 0, 0, 0.3)`;

    this.elements.currentChannelName.textContent = signal ? signal.name : 'NO SIGNAL';
    this.elements.currentStrength.textContent = `${(strength * 100).toFixed(1)}%`;
    this.elements.currentRGB.textContent = `${Math.round(color[0] * 255)}, ${Math.round(color[1] * 255)}, ${Math.round(color[2] * 255)}`;
    this.elements.currentHEX.textContent = rgbToHex(color[0], color[1], color[2]).toUpperCase();

    this.updateGradientBar();
    this.elements.gradientMarker.style.left = `${strength * 100}%`;

    const { vhfMatch, uhfMatch, antennaMatch } = this.currentMatch;
    this.setBreakdownBar(this.elements.vhfBreakdown, this.elements.vhfValueDisplay, vhfMatch, color);
    this.setBreakdownBar(this.elements.uhfBreakdown, this.elements.uhfValueDisplay, uhfMatch, color);
    this.setBreakdownBar(this.elements.antennaBreakdown, this.elements.antennaValueDisplay, antennaMatch, color);

    const paletteCells = this.elements.screenPalette.querySelectorAll('.palette-cell');
    paletteCells.forEach((cell, idx) => {
      const t = (idx + 1) / paletteCells.length;
      const noise = (Math.random() - 0.5) * 0.08;
      const mixedColor = mixColorWithBlack(color, Math.max(0, Math.min(1, t * strength + noise)));
      (cell as HTMLElement).style.backgroundColor = rgbToCssString(mixedColor[0], mixedColor[1], mixedColor[2]);
    });

    const channelItems = this.elements.channelList.querySelectorAll('.channel-item');
    channelItems.forEach((item) => {
      const el = item as HTMLElement;
      const signalId = el.dataset.signalId;
      const isActive = signal && signal.id === signalId;
      el.classList.toggle('active', !!isActive);

      const strengthEl = el.querySelector('[data-strength]');
      if (strengthEl) {
        if (isActive) {
          (strengthEl as HTMLElement).textContent = `${(strength * 100).toFixed(0)}%`;
          (strengthEl as HTMLElement).style.color = rgbToCssString(color[0], color[1], color[2]);
        } else {
          (strengthEl as HTMLElement).textContent = '--';
          (strengthEl as HTMLElement).style.color = '';
        }
      }
    });
  }

  private setBreakdownBar(fillEl: HTMLElement, valueEl: HTMLElement, value: number, color: [number, number, number]): void {
    const percent = Math.max(0, Math.min(100, value * 100));
    fillEl.style.width = `${percent.toFixed(1)}%`;

    const barColor = mixColorWithBlack(color, 0.3 + value * 0.7);
    fillEl.style.backgroundColor = rgbToCssString(barColor[0], barColor[1], barColor[2]);
    fillEl.style.boxShadow = `0 0 8px ${rgbToCssString(barColor[0], barColor[1], barColor[2])}80`;
    valueEl.textContent = `${percent.toFixed(0)}%`;
  }

  private animate(): void {
    if (this.weatherSystem) {
      const weatherResult = this.weatherSystem.update();
      this.weatherOffset = weatherResult.offset;
      this.updateSignalMatch();
      this.updateSmoothing();

      if (this.renderer) {
        this.renderer.render({
          signalStrength: this.smoothedStrength,
          staticAmount: this.smoothedStatic,
          distortionAmount: this.smoothedDistortion,
          vhsTint: this.smoothedVhsTint,
          signalColor: this.smoothedSignalColor,
          rainIntensity: weatherResult.rainIntensity,
          flash: weatherResult.flash
        });
      }

      this.audioManager.setNoiseIntensity(this.smoothedStrength);
      if (this.currentMatch.signal && this.smoothedStrength > 0.3) {
        const baseFreq = this.currentMatch.signal.id === 'signal_01' ? 220
          : this.currentMatch.signal.id === 'signal_02' ? 440
          : this.currentMatch.signal.id === 'signal_03' ? 660
          : 330;
        const wobble = Math.sin(performance.now() * 0.008) * 15;
        this.audioManager.setSignalTone(baseFreq + wobble, this.smoothedStrength);
      } else {
        this.audioManager.setSignalTone(0, 0);
      }
      this.audioManager.update();

      this.updateUI();
    }

    requestAnimationFrame(() => this.animate());
  }
}

window.addEventListener('DOMContentLoaded', async () => {
  const game = new Game();
  await game.init();
});
