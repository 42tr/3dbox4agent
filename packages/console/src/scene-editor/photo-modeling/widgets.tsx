import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowCounterClockwise, Cube, FrameCorners, Check, Camera, ImageSquare } from '@phosphor-icons/react';
import {
  axes,
  calibrate,
  makeModel,
  rounded,
  templates,
  type Placement,
  type Recipe,
  type Template,
} from './model';
import { createViewer } from './geometry';
import { footprint } from './project';
import type { Rect } from './analysis';

export function Numeric({
  value,
  label,
  unit,
  min,
  max,
  step = 1,
  onChange,
  disabled = false,
}: {
  value: number;
  label: string;
  unit?: string;
  min: number;
  max: number;
  step?: number;
  disabled?: boolean;
  onChange: (v: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const ref = useRef<HTMLInputElement>(null);
  const shown = Number(value.toFixed(unit === 'mm' ? 2 : 4));
  const invalid =
    draft !== null &&
    (draft === '' || !Number.isFinite(Number(draft)) || Number(draft) < min || Number(draft) > max);
  return (
    <label className="pm-field">
      <span>{label}</span>
      <span className="pm-number">
        <input
          ref={ref}
          type="number"
          aria-label={label}
          step={step}
          min={min}
          max={max}
          disabled={disabled}
          value={draft ?? shown}
          aria-invalid={invalid}
          onChange={(e) => setDraft(e.currentTarget.value)}
          onBlur={() => {
            if (draft !== null && !invalid && Number(draft) !== shown) onChange(Number(draft));
            setDraft(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') ref.current?.blur();
            if (e.key === 'Escape') {
              e.stopPropagation();
              setDraft(null);
            }
          }}
        />
        {unit && <small>{unit}</small>}
      </span>
      {invalid && (
        <small className="pm-warn">
          范围 {min} – {max}
        </small>
      )}
    </label>
  );
}
export function Dimensions({
  model,
  update,
  linked = false,
  disabled = false,
}: {
  model: Recipe;
  update: (next: Recipe) => void;
  linked?: boolean;
  disabled?: boolean;
}) {
  const [scale, setScale] = useState(linked),
    [error, setError] = useState('');
  return (
    <>
      <div className="pm-dims">
        {[0, 2, 1].map((i) => (
          <div key={i}>
            <Numeric
              label={axes[i]}
              value={model.size[i]}
              min={0.1}
              max={100}
              step={0.01}
              unit="m"
              disabled={disabled}
              onChange={(v) => {
                try {
                  update(calibrate(model, i, v, scale));
                  setError('');
                } catch (e) {
                  setError((e as Error).message);
                }
              }}
            />
            <button
              type="button"
              disabled={disabled}
              className="pm-source"
              data-locked={model.sources[i] === '实测'}
              title="切换实测锁定"
              onClick={() => {
                const sources: Recipe['sources'] = [...model.sources];
                sources[i] = sources[i] === '实测' ? '估算' : '实测';
                update({ ...model, sources });
              }}
            >
              {model.sources[i]}
              {model.sources[i] === '实测' ? ' ✓' : ''}
            </button>
          </div>
        ))}
      </div>
      {linked && (
        <label className="pm-check">
          <input type="checkbox" checked={scale} onChange={(e) => setScale(e.target.checked)} />
          按比例调整未锁定的尺寸
        </label>
      )}
      {error && <p className="pm-warn">{error}</p>}
    </>
  );
}

export function Illustration({ kind }: { kind: Template }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 240 180" className="pm-illustration">
      <ellipse fill="#0e1926" opacity=".5" cx="119" cy="157" rx="90" ry="11" />
      {kind === 'cabinet' ? (
        <>
          <path fill="#ffcd7b" d="M54 24L92 8 185 21 146 40Z" />
          <path fill="#a85122" d="M146 40L185 21V139L146 162Z" />
          <g transform="translate(54 24) skewY(10)">
            <rect width="92" height="122" fill="#ed842e" />
            <rect x="4" y="5" width="84" height="108" stroke="#955226" fill="#ff9c3d" />
            <rect x="13" y="16" width="56" height="23" fill="#263648" />
            <rect x="19" y="20" width="27" height="9" fill="#93daca" />
            <circle cx="59" cy="27" r="5" fill="#eb5847" />
            <rect x="75" y="49" width="5" height="23" fill="#343434" />
            <path d="M42 49L32 66H52Z" stroke="#583100" fill="#ffdf49" />
            {Array.from({ length: 7 }, (_, i) => (
              <rect key={i} x="17" y={79 + i * 4} width="51" height="2" fill="#69331b" />
            ))}
            <rect y="114" width="92" height="8" fill="#354255" />
          </g>
        </>
      ) : kind === 'container' ? (
        <>
          <path fill="#93bcd1" d="M12 48L66 28 226 52 172 78Z" />
          <path fill="#416783" d="M172 78L226 52V130L172 160Z" />
          <g transform="translate(12 48) skewY(10)">
            <rect width="160" height="82" fill="#568cb2" />
            {Array.from({ length: 15 }, (_, i) => (
              <rect key={i} x={7 + i * 10} y="6" width="4" height="70" fill="#376587" />
            ))}
          </g>
          {[187, 199, 212].map((x) => (
            <path key={x} d={'M' + x + ' ' + (173 - x * 0.52) + 'v72'} stroke="#b2c9d8" strokeWidth="3" />
          ))}
        </>
      ) : kind === 'assembly' ? (
        <>
          <path fill="#7d74bd" d="M34 71l42 18v65l-42-18z" />
          <path fill="#524983" d="M76 89l41-18v65l-41 18z" />
          <path fill="#b8adff" d="M34 71l42-18 41 18-41 18z" />
          <path fill="#2f9689" d="M130 57v73a37 14 0 0 0 74 0V57Z" />
          <ellipse cx="167" cy="57" rx="37" ry="14" fill="#91edd5" />
          <circle cx="124" cy="124" r="34" fill="#e58942" />
          <ellipse cx="112" cy="109" rx="13" ry="10" fill="#ffc679" />
        </>
      ) : (
        <>
          <ellipse cx="120" cy="137" rx="62" ry="20" fill="#8299ab" />
          <rect x="58" y="38" width="124" height="100" fill="#98b1c3" />
          <ellipse cx="120" cy="38" rx="62" ry="20" fill="#c4d4df" />
          <ellipse cx="120" cy="32" rx="21" ry="8" fill="#5f7d93" />
          {[56, 86, 116].map((v) => (
            <path key={v} d={'M58 ' + v + 'c0 24 124 24 124 0'} stroke="#526c85" strokeWidth="6" fill="none" />
          ))}
        </>
      )}
    </svg>
  );
}
export function TemplatePicker({ start, back }: { start: (model: Recipe) => void; back: () => void }) {
  const [model, set] = useState(() => makeModel('cabinet'));
  return (
    <>
      <div className="pm-modal-body">
        <h2>从参数模板开始</h2>
        <p>
          {model.template === 'assembly'
            ? '从一个长方体开始，可添加、复制或调整不同形状的部件。'
            : '选择接近的外形，尺寸和部件可以继续修改。'}
        </p>
        <div className="pm-options">
          {(Object.keys(templates) as Template[]).map((t) => (
            <button key={t} aria-pressed={model.template === t} onClick={() => set(makeModel(t))}>
              <Illustration kind={t} />
              {templates[t]}
            </button>
          ))}
        </div>
        <Dimensions model={model} update={set} />
      </div>
      <footer>
        <button onClick={back}>返回</button>
        <button className="pm-primary" onClick={() => start(model)}>
          开始编辑
        </button>
      </footer>
    </>
  );
}

export function Start({ choose, manual, error }: { choose: () => void; manual: () => void; error: string }) {
  return (
    <>
      <div className="pm-start pm-modal-body">
        <button className="pm-drop" onClick={choose}>
          <ImageSquare size={70} weight="duotone" />
          <strong>拖入一张物体照片</strong>
          <span>JPG 或 PNG · 最大 15 MiB</span>
          <span className="pm-primary">
            <Camera size={20} />
            选择照片或拍照
          </span>
          <small>确认分析前，照片只在本机预览。</small>
        </button>
        <div>
          <h3>怎样拍更容易识别？</h3>
          <Illustration kind="cabinet" />
          {['每次只选一个物体', '拍全轮廓，避开遮挡与反光', '准备一个实测尺寸用于校准'].map((s) => (
            <p className="pm-tip" key={s}>
              <Check />
              {s}
            </p>
          ))}
        </div>
      </div>
      {error && (
        <p role="alert" className="pm-error">
          {error}
        </p>
      )}
      <footer>
        <span>没有合适的照片？</span>
        <button onClick={manual}>从参数模板开始</button>
      </footer>
    </>
  );
}

// Place overlays against the fitted bitmap, not against the letterbox.
export function ImageFrame({ image, children }: { image: HTMLCanvasElement; children?: React.ReactNode }) {
  const holder = useRef<HTMLDivElement>(null),
    inner = useRef<HTMLDivElement>(null),
    canvas = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const target = canvas.current!;
    target.width = image.width;
    target.height = image.height;
    target.getContext('2d')!.drawImage(image, 0, 0);
    const resize = () => {
      const box = holder.current!,
        frame = inner.current!;
      const ratio = Math.min(box.clientWidth / image.width, box.clientHeight / image.height);
      frame.style.width = image.width * ratio + 'px';
      frame.style.height = image.height * ratio + 'px';
    };
    const observer = new ResizeObserver(resize);
    observer.observe(holder.current!);
    resize();
    return () => observer.disconnect();
  }, [image]);
  return (
    <div className="pm-image" ref={holder}>
      <div ref={inner}>
        <canvas ref={canvas} aria-label="照片预览" />
        {children}
      </div>
    </div>
  );
}

const clamp = (v: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));
const rectStyle = (q: Rect) => ({
  left: q.x * 100 + '%',
  top: q.y * 100 + '%',
  width: q.w * 100 + '%',
  height: q.h * 100 + '%',
});
export function Crop({
  image,
  rect,
  setRect,
  masks,
  setMasks,
  masking,
}: {
  image: HTMLCanvasElement;
  rect: Rect;
  setRect: (r: Rect) => void;
  masks: Rect[];
  setMasks: (r: Rect[]) => void;
  masking: boolean;
}) {
  const drag = useRef<{ x: number; y: number; r: Rect; mode: string } | null>(null);
  const [mask, setMask] = useState<Rect | null>(null);
  function point(e: React.PointerEvent<HTMLDivElement>) {
    const b = e.currentTarget.getBoundingClientRect();
    return { x: clamp((e.clientX - b.left) / b.width), y: clamp((e.clientY - b.top) / b.height) };
  }
  return (
    <ImageFrame image={image}>
      <div
        className="pm-region"
        data-mask={masking}
        onPointerDown={(e) => {
          if (!e.isPrimary || e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = {
            ...point(e),
            r: rect,
            mode: masking
              ? 'mask'
              : rect.w === 1 && rect.h === 1 && (e.target as HTMLElement).dataset.handle === 'move'
                ? 'new'
                : (e.target as HTMLElement).dataset.handle || 'new',
          };
        }}
        onPointerMove={(e) => {
          const a = drag.current;
          if (!a || !e.isPrimary) return;
          const { x, y } = point(e),
            { r, mode } = a;
          if (mode === 'move') {
            setRect({ ...r, x: clamp(r.x + x - a.x, 0, 1 - r.w), y: clamp(r.y + y - a.y, 0, 1 - r.h) });
            return;
          }
          const px = mode.length === 2 ? (mode.endsWith('l') ? r.x + r.w : r.x) : a.x;
          const py = mode.length === 2 ? (mode.startsWith('t') ? r.y + r.h : r.y) : a.y;
          const next = { x: Math.min(x, px), y: Math.min(y, py), w: Math.abs(x - px), h: Math.abs(y - py) };
          if (mode === 'mask') setMask(next);
          else if (next.w > 0.04 && next.h > 0.04) setRect(next);
        }}
        onPointerUp={(e) => {
          if (!e.isPrimary) return;
          if (mask && mask.w && mask.h) setMasks([...masks, mask]);
          drag.current = null;
          setMask(null);
        }}
        onPointerCancel={() => {
          drag.current = null;
          setMask(null);
        }}
      >
        <div className="pm-crop" data-handle="move" style={rectStyle(rect)}>
          {['tl', 'tr', 'bl', 'br'].map((c) => (
            <i key={c} data-handle={c} />
          ))}
        </div>
        {[...masks, ...(mask ? [mask] : [])].map((r, i) => (
          <div key={i} className="pm-mask" style={rectStyle(r)} />
        ))}
      </div>
    </ImageFrame>
  );
}

export function Viewer({
  model,
  id,
  pick,
  placement,
  others,
  onFailure,
}: {
  model: Recipe;
  id?: string;
  pick?: (id: string) => void;
  placement?: Placement;
  others?: any[];
  onFailure?: () => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null),
    view = useRef<ReturnType<typeof createViewer> | null>(null);
  const [failed, fail] = useState(false);
  const events = useRef({ pick, onFailure });
  events.current = { pick, onFailure };
  useLayoutEffect(() => {
    function fallback() {
      fail(true);
      events.current.onFailure?.();
    }
    try {
      const live = createViewer(canvas.current, (part: string) => events.current.pick?.(part), fallback);
      view.current = live;
      return () => {
        view.current = null;
        live.dispose();
      };
    } catch {
      fallback();
    }
  }, []);
  useLayoutEffect(() => {
    view.current?.update(model, id, placement, others ?? []);
  }, [model, placement, others]);
  useEffect(() => view.current?.select(id), [id]);
  return (
    <div className="pm-view">
      <canvas ref={canvas} aria-label="模型三维预览" />
      {failed ? (
        <div className="pm-fallback">
          <p>三维预览不可用，仍可编辑参数并保存草稿。</p>
        </div>
      ) : (
        <div className="pm-tools">
          <button onClick={() => view.current?.reset(false)}>
            <Cube />
            透视
          </button>
          <button onClick={() => view.current?.reset(true)}>
            <FrameCorners />
            正面
          </button>
          <button aria-label="重置视角" onClick={() => view.current?.reset(false)}>
            <ArrowCounterClockwise />
          </button>
        </div>
      )}
      <span className="pm-measure">
        {model.size[0].toFixed(2)} × {model.size[2].toFixed(2)} × {model.size[1].toFixed(2)} m
      </span>
    </div>
  );
}

export function MapView({
  model,
  pos,
  side,
  others,
  change,
  fixed,
}: {
  model: Recipe;
  pos: Placement;
  side: number;
  others: any[];
  change: (p: Placement) => void;
  fixed: boolean;
}) {
  const [overview, setOverview] = useState(false);
  const b = footprint(model, pos);
  const [focus, setFocus] = useState([pos.x, pos.z]);
  const span = overview ? side : Math.min(side, Math.max(b.w, b.h, 2) * 4);
  const cx = overview ? side / 2 : focus[0],
    cy = overview ? side / 2 : focus[1];
  const scale = span / 540,
    grid = overview ? 5 : Math.max(0.5, Math.ceil(span / 15));
  function place(e: React.PointerEvent<SVGSVGElement>) {
    const svg = e.currentTarget;
    if (fixed || !e.isPrimary || !svg.hasPointerCapture(e.pointerId)) return;
    const point = new DOMPoint(e.clientX, e.clientY).matrixTransform(svg.getScreenCTM()!.inverse());
    change({ ...pos, x: rounded(clamp(point.x, 0, side)), z: rounded(clamp(point.y, 0, side)) });
  }
  useEffect(() => {
    if (Math.abs(pos.x - cx) > span * 0.48 || Math.abs(pos.z - cy) > span * 0.48) setFocus([pos.x, pos.z]);
  }, [pos.x, pos.z, overview]);
  return (
    <div className="pm-map">
      <svg
        aria-label="场景俯视占地"
        viewBox={[cx - span / 2, cy - span / 2, span, span].join(' ')}
        onPointerDown={(e) => {
          if (!fixed && e.isPrimary) {
            e.currentTarget.setPointerCapture(e.pointerId);
            place(e);
          }
        }}
        onPointerMove={place}
        onPointerUp={() => {
          if (overview) setFocus([pos.x, pos.z]);
        }}
      >
        <defs>
          <pattern id="pm-grid" width={grid} height={grid} patternUnits="userSpaceOnUse">
            <path d={'M0 ' + grid + ' V0 H' + grid} stroke="#48617b" strokeWidth={scale * 1.4} fill="none" />
          </pattern>
        </defs>
        <rect width={side} height={side} fill="#24384e" />
        <rect width={side} height={side} fill="url(#pm-grid)" stroke="#91a9c1" strokeWidth={scale * 2} />
        {others.map((e) => (
          <g key={e.id} transform={'translate(' + e.position[0] + ' ' + e.position[2] + ')'}>
            <rect
              x={-e.size[0] / 2}
              y={-e.size[2] / 2}
              width={e.size[0]}
              height={e.size[2]}
              transform={'rotate(' + (-e.rotation * 180) / Math.PI + ')'}
              fill={e.kind === 'obstacle' ? '#657387' : '#405d73'}
              stroke="#9cb1ca"
              strokeWidth={scale}
              opacity=".8"
            />
            <text y={-e.size[2] / 2 - scale * 6} textAnchor="middle" fontSize={scale * 12} fill="#c8dbec">
              {e.name.slice(0, 12)}
            </text>
          </g>
        ))}
        <g transform={'translate(' + pos.x + ' ' + pos.z + ') rotate(' + (-pos.rotation * 180) / Math.PI + ')'}>
          <rect
            x={-model.size[0] / 2}
            y={-model.size[2] / 2}
            width={model.size[0]}
            height={model.size[2]}
            fill={model.parts.find((p) => p.visible)!.color}
            stroke="#fff"
            strokeWidth={scale}
          />
          <path
            d={
              'M0 0v' +
              (model.size[2] / 2 + scale * 19) +
              'l-' +
              scale * 7 +
              ' -' +
              scale * 9 +
              'm' +
              scale * 7 +
              ' ' +
              scale * 9 +
              'l' +
              scale * 7 +
              ' -' +
              scale * 9
            }
            stroke="#fff"
            strokeWidth={scale * 2}
            fill="none"
          />
        </g>
        {pos.kind === 'obstacle' && (
          <rect
            x={b.x}
            y={b.y}
            width={b.w}
            height={b.h}
            fill="#efa24144"
            stroke="#ffce81"
            strokeWidth={scale * 2}
            strokeDasharray={scale * 5}
          />
        )}
        <text x={pos.x} y={b.y - scale * 14} textAnchor="middle" fill="white" fontSize={scale * 15}>
          {b.w.toFixed(2)} × {b.h.toFixed(2)} m
        </text>
      </svg>
      <div className="pm-tools">
        <button
          aria-pressed={overview}
          onClick={() => {
            setFocus([pos.x, pos.z]);
            setOverview(!overview);
          }}
        >
          {overview ? '局部放大' : '场景全览'}
        </button>
      </div>
      <span className="pm-measure">
        {fixed ? '保留原位置' : '点击或拖动放置'} · 每格 {grid} m
      </span>
    </div>
  );
}
