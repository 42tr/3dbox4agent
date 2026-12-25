import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowCounterClockwise,
  ArrowClockwise,
  Check,
  Copy,
  Eye,
  EyeSlash,
  Plus,
  Sparkle,
  WarningCircle,
  ArrowUp,
  MagnifyingGlassPlus,
  Trash,
} from '@phosphor-icons/react';
import {
  adjustable,
  addPlate,
  mergePlates,
  tracePlate,
  countLimit,
  firstVisibleId,
  frontRect,
  getPart,
  isExtra,
  issue,
  makeModel,
  materials,
  maxVents,
  patchPart,
  rounded,
  templates,
  ventClearance,
  type Draft,
  type Material,
  type Part,
  type Recipe,
} from './model';
import { addSolid, axial, directions, isSolid, MAX_SOLIDS, shapes, withSolids, type Solid } from './assembly';
import { applyChange, changes, describe } from './instructions';
import { Crop, Dimensions, ImageFrame, MapView, Numeric, Viewer } from './widgets';
import { footprint, outside } from './project';
import type { Detection } from './analysis';

type Content = {
  draft: Draft;
  select: (id: string) => void;
  update: (m: Recipe, selection?: string) => void;
  image?: HTMLCanvasElement;
  problem: (text: string) => void;
};
function Name({ value, change, label }: { value: string; change: (s: string) => void; label: string }) {
  const [text, setText] = useState<string | null>(null);
  return (
    <label>
      {label}
      <input
        aria-label={label}
        value={text ?? value}
        maxLength={label === '模型名称' ? 100 : 64}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => {
          if (text?.trim() && text.trim() !== value) change(text.trim());
          setText(null);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur();
          if (e.key === 'Escape') {
            e.stopPropagation();
            setText(null);
          }
        }}
      />
    </label>
  );
}
function PartList({ draft, select, update, problem }: Content) {
  const { model, selection } = draft;
  const assembly = model.template === 'assembly';
  const visible = model.parts.filter((v) => v.visible).length;
  return (
    <div className="pm-list">
      {model.parts.map((p, i) => (
        <div key={p.id} data-selected={selection === p.id} data-removed={!p.visible}>
          <button aria-pressed={selection === p.id} onClick={() => select(p.id)}>
            <b>{String(i + 1).padStart(2, '0')}</b>
            <span title={p.name}>{p.name}</span>
            {p.count && <small>× {p.count}</small>}
          </button>
          {p.id !== 'body' && (
            <button
              aria-label={(p.visible ? '忽略' : '恢复') + p.name}
              title={p.visible ? '暂不生成这个部件' : '恢复部件'}
              disabled={assembly && p.visible && visible === 1}
              onClick={() => {
                try {
                  update(patchPart(model, p.id, { visible: !p.visible }), p.id);
                } catch (e) {
                  problem((e as Error).message);
                }
              }}
            >
              {p.visible ? <Eye /> : <EyeSlash />}
            </button>
          )}
        </div>
      ))}
      {model.template !== 'tank' && (
        <button
          className="pm-add"
          disabled={assembly && model.parts.length >= MAX_SOLIDS}
          onClick={() => {
            try {
              const next = assembly ? addSolid(model) : addPlate(model);
              update(next, next.parts[next.parts.length - 1].id);
            } catch (e) {
              problem((e as Error).message);
            }
          }}
        >
          <Plus />
          {assembly ? (model.parts.length >= MAX_SOLIDS ? '已达部件上限' : '添加部件') : '添加面板'}
        </button>
      )}
    </div>
  );
}
export function Identify(
  props: Content & { local: boolean; matched: Detection[]; replace: () => void; template: () => void }
) {
  const {
    draft: { model, selection },
    image,
    select,
    update,
    replace,
    template,
    local,
    matched,
  } = props;
  const p = getPart(model, selection);
  const unmatched = model.parts.filter(
    (part) => ['panel', 'handle', 'vents'].includes(part.id) && !matched.some((d) => d.id === part.id)
  );
  const hasUnmatched = unmatched.some((part) => part.visible);
  function toggleUnmatched() {
    const parts = model.parts.map((part) =>
      unmatched.includes(part) ? { ...part, visible: !hasUnmatched } : part
    );
    update({ ...model, parts }, hasUnmatched && unmatched.includes(p) ? 'body' : selection);
  }
  const [moving, setMoving] = useState(false);
  const [tracing, setTracing] = useState(false);
  const [area, setArea] = useState({ x: 0.35, y: 0.45, w: 0.2, h: 0.1 });
  function finishPlate() {
    try {
      const next = tracePlate(model, area);
      update(next, next.parts[next.parts.length - 1].id);
      setTracing(false);
    } catch (e) {
      props.problem((e as Error).message);
    }
  }
  return (
    <div className="pm-identify">
      <div className="pm-main">
        <div className="pm-photo-area">
          {image && tracing ? (
            <Crop image={image} rect={area} setRect={setArea} masks={[]} setMasks={() => {}} masking={false} />
          ) : image ? (
            <ImageFrame image={image}>
              {model.parts.map(
                (v, i) =>
                  v.visible && (
                    <button
                      className="pm-pin"
                      key={v.id}
                      style={{ left: v.pin[0] * 100 + '%', top: v.pin[1] * 100 + '%' }}
                      aria-label={'标注 ' + v.name}
                      aria-pressed={selection === v.id}
                      onClick={() => select(v.id)}
                    >
                      {String(i + 1).padStart(2, '0')}
                      {selection === v.id && (
                        <span style={v.pin[0] > 0.55 ? { right: 34 } : { left: 34 }}>{v.name}</span>
                      )}
                    </button>
                  )
              )}
              {moving && (
                <button
                  className="pm-move-pin"
                  aria-label="选择新标注位置"
                  onClick={(e) => {
                    const box = e.currentTarget.getBoundingClientRect();
                    update(
                      patchPart(model, p.id, {
                        pin: [(e.clientX - box.left) / box.width, (e.clientY - box.top) / box.height],
                      })
                    );
                    setMoving(false);
                  }}
                />
              )}
            </ImageFrame>
          ) : (
            <div className="pm-fallback">已恢复参数。原照片未保留，可重新选择参考图。</div>
          )}
        </div>
        <div className="pm-row">
          {tracing ? (
            <>
              <button onClick={() => setTracing(false)}>取消框选</button>
              <button className="pm-primary" onClick={finishPlate}>
                添加选区面板
              </button>
              <span>框选正面的矩形部件，位置与大小可在下一步微调。</span>
            </>
          ) : (
            <>
              <button onClick={replace}>更换照片</button>
              {image && model.template !== 'tank' && model.template !== 'assembly' && (
                <button
                  onClick={() => {
                    setMoving(false);
                    setTracing(true);
                  }}
                >
                  框选补充面板
                </button>
              )}
              {image && (
                <button aria-pressed={moving} onClick={() => setMoving(!moving)}>
                  {moving ? '取消移动' : '移动标注'}
                </button>
              )}
              <span>{moving ? '点击图片放置标注' : '标注指向参考位置，下一步可调整几何。'}</span>
            </>
          )}
        </div>
      </div>
      <div className="pm-panel">
        <div className="pm-heading">
          <h2>{templates[model.template]}</h2>
          <button onClick={template}>换模板</button>
        </div>
        <p className={local ? 'pm-warn' : 'pm-good'}>
          {model.template === 'assembly'
            ? local
              ? '本机建模 · 可从基础形状开始，逐个补充部件。'
              : 'AI 拆分 · 已用几何体近似还原主体。深度和遮挡处为估算，请对照照片核对。'
            : local
              ? !image
                ? '本机草稿 · 已恢复上次保存的部件参数。'
                : '本机匹配 · 按选区估算宽高比和主色。' +
                  (matched.length
                    ? '检测到' + matched.map((d) => d.label).join('、') + '，其余部件来自模板。'
                    : '部件来自模板，请核对尺寸和位置。')
              : 'AI 建议 · 请逐项核对可见部件和尺寸。'}
        </p>
        {local && image && unmatched.length > 0 && (
          <button onClick={toggleUnmatched} title={unmatched.map((part) => part.name).join('、')}>
            {hasUnmatched ? '隐藏未匹配的正面附件' : '恢复未匹配的正面附件'}
          </button>
        )}
        <Name value={model.name} change={(name) => update({ ...model, name })} label="模型名称" />
        <h3>校准外形尺寸</h3>
        <Dimensions model={model} update={update} linked />
        {model.template === 'container' && (
          <p className="pm-warn">宽度指集装箱长边。斜拍或拍到端面时，选区比例可能低估长度，请用实测值校准。</p>
        )}
        {model.template === 'container' && model.sources[0] === '估算' && (
          <button
            onClick={() => {
              const width = makeModel('container').size[0];
              update({
                ...model,
                size: [width, model.size[1], model.size[2]],
                sources: ['默认', model.sources[1], model.sources[2]],
              });
            }}
          >
            采用模板长边 {makeModel('container').size[0]} m
          </button>
        )}
        <p>
          输入已知尺寸后锁定该轴。
          {model.template === 'assembly'
            ? '可点击「实测」解锁，允许部件改变整体尺寸。'
            : '照片无法确定的背面按模板简化。'}
        </p>
        <h3>核对部件 · {model.parts.filter((v) => v.visible).length} 组</h3>
        <PartList {...props} />
        <Name
          key={p.id}
          value={p.name}
          change={(name) => update(patchPart(model, p.id, { name }))}
          label="所选部件名称"
        />
        {isExtra(p.id) && model.parts.filter((item) => isExtra(item.id)).length > 1 && (
          <label>
            将其他面板合并到当前面板
            <select
              value=""
              onChange={(e) => {
                try {
                  update(mergePlates(model, p.id, e.target.value));
                } catch (e) {
                  props.problem((e as Error).message);
                }
              }}
            >
              <option value="" disabled>
                选择要合并的面板
              </option>
              {model.parts
                .filter((item) => isExtra(item.id) && item.id !== p.id)
                .map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
            </select>
          </label>
        )}
        <p>点击眼睛图标可忽略或恢复部件。</p>
      </div>
    </div>
  );
}

function SolidControls({
  p,
  values,
  edit,
}: {
  p: Solid;
  values: ReturnType<typeof describe>;
  edit: (patch: unknown) => void;
}) {
  return (
    <div className="pm-solid">
      <div className={axial(p.shape) ? 'pm-fields' : ''}>
        <label>
          形状
          <select aria-label="部件形状" value={p.shape} onChange={(e) => edit({ shape: e.target.value })}>
            {Object.entries(shapes).map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
        </label>
        {axial(p.shape) && (
          <label>
            朝向
            <select aria-label="部件朝向" value={p.axis} onChange={(e) => edit({ axis: e.target.value })}>
              {Object.entries(directions).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      <div className="pm-dims">
        {(['width', 'height', 'depth'] as const).map((key, i) => (
          <Numeric
            key={key}
            label={['部件宽度', '部件高度', '部件深度'][i]}
            unit="mm"
            value={values[key]!}
            min={0.1}
            max={100000}
            onChange={(v) => edit({ [key]: v })}
          />
        ))}
      </div>
      <div className="pm-dims">
        {(['x', 'y', 'z'] as const).map((key, i) => (
          <Numeric
            key={key}
            label={['中心 X', '中心 Y', '中心 Z'][i]}
            unit="mm"
            value={values[key]!}
            min={-100000}
            max={100000}
            onChange={(v) => edit({ [key]: v })}
          />
        ))}
      </div>
      <p>以初始底面中心为原点，X 向右、Y 向上、Z 向前。</p>
      <div className="pm-dims">
        {(['rx', 'ry', 'rz'] as const).map((key, i) => (
          <Numeric
            key={key}
            label={['绕 X 轴', '绕 Y 轴', '绕 Z 轴'][i]}
            unit="°"
            value={values[key]!}
            min={-360}
            max={360}
            onChange={(v) => edit({ [key]: v })}
          />
        ))}
      </div>
    </div>
  );
}

function Inspector({ draft: { model, selection }, update, problem }: Content) {
  const p = getPart(model, selection),
    values = describe(model, p.id);
  function patch(data: Partial<Part>) {
    try {
      update(patchPart(model, p.id, data));
    } catch (e) {
      problem((e as Error).message);
    }
  }
  function edit(data: unknown) {
    try {
      update(applyChange(model, p.id, data));
    } catch (e) {
      problem((e as Error).message);
    }
  }
  return (
    <>
      <div className="pm-heading">
        <h2>{p.name}</h2>
        <span>{p.count ? '线性阵列' : '部件属性'}</span>
      </div>
      <Name key={p.id} value={p.name} change={(name) => patch({ name })} label="部件名称" />
      {!p.visible ? (
        <button onClick={() => patch({ visible: true })}>恢复此部件</button>
      ) : (
        <>
          {isSolid(p) && <SolidControls p={p} values={values} edit={edit} />}
          {p.count !== undefined && (
            <Numeric
              value={p.count}
              label="数量"
              unit={p.id === 'vents' ? '条' : '个'}
              min={1}
              max={countLimit(p.id)}
              onChange={(count) => edit({ count })}
            />
          )}
          {p.pitch !== undefined && (
            <>
              <Numeric
                label="中心间距"
                unit="mm"
                value={values.pitch!}
                min={1}
                max={10000}
                onChange={(pitch) => edit({ pitch })}
              />
              <label>
                固定位置
                <select aria-label="固定位置" value={p.anchor} onChange={(e) => edit({ anchor: e.target.value })}>
                  <option value="bottom">底边 · 向上排列</option>
                  <option value="top">顶边 · 向下排列</option>
                </select>
              </label>
            </>
          )}
          {adjustable(p) && (
            <div className="pm-fields">
              {(['width', 'height', 'x', 'y'] as const).map((k, i) => (
                <Numeric
                  key={k}
                  label={
                    [
                      p.pitch ? '单条宽度' : '部件宽度',
                      p.pitch ? '单条高度' : '部件高度',
                      '距左边',
                      p.pitch ? '固定端距底' : '距底边',
                    ][i]
                  }
                  unit="mm"
                  value={values[k]!}
                  min={0.1}
                  max={model.size[i % 2] * 1000}
                  onChange={(v) => edit({ [k]: v })}
                />
              ))}
            </div>
          )}
          <label>
            材质
            <select
              aria-label="材质"
              value={p.material}
              onChange={(e) => patch({ material: e.target.value as Material })}
            >
              {Object.entries(materials).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
          <div className="pm-color">
            <label>
              颜色
              <input
                aria-label="部件颜色"
                type="color"
                value={p.color}
                onChange={(e) => patch({ color: e.target.value })}
              />
            </label>
            {['#ed892e', '#4379b5', '#5d9b83', '#e8e9e9', '#778899', '#273444'].map((c) => (
              <button
                key={c}
                style={{ background: c }}
                aria-label={'使用颜色 ' + c}
                aria-pressed={p.color === c}
                onClick={() => patch({ color: c })}
              />
            ))}
          </div>
          {p.id === 'body' && (
            <>
              <h3>整体尺寸</h3>
              <Dimensions model={model} update={update} linked />
            </>
          )}
        </>
      )}
      {isSolid(p) && (
        <div className="pm-row">
          <button
            disabled={model.parts.length >= MAX_SOLIDS}
            onClick={() => {
              try {
                const next = addSolid(model, p);
                update(next, next.parts[next.parts.length - 1].id);
              } catch (e) {
                problem((e as Error).message);
              }
            }}
          >
            <Copy />
            复制部件
          </button>
          <button
            disabled={!model.parts.some((item) => item !== p && item.visible)}
            onClick={() => {
              try {
                const next = withSolids(
                  model,
                  model.parts.filter((item) => item !== p)
                );
                update(next, firstVisibleId(next));
              } catch (e) {
                problem((e as Error).message);
              }
            }}
          >
            <Trash />
            删除部件
          </button>
        </div>
      )}
      {isExtra(p.id) && (
        <button onClick={() => update({ ...model, parts: model.parts.filter((q) => q.id !== p.id) }, 'body')}>
          <Trash />
          删除附加面板
        </button>
      )}
      <details className="pm-more">
        <summary>模型名称与尺寸</summary>
        <Name value={model.name} change={(name) => update({ ...model, name })} label="模型名称" />
        {p.id !== 'body' && <Dimensions model={model} update={update} linked />}
      </details>
    </>
  );
}
function Review({
  before,
  next,
  id,
  accept,
  discard,
  revise,
}: {
  before: Recipe;
  next: Recipe;
  id: string;
  accept: () => void;
  discard: () => void;
  revise: (m: Recipe) => void;
}) {
  const p = getPart(next, id),
    error = issue(next);
  const delta = p.pitch
    ? rounded((frontRect(p, next.size).top - frontRect(getPart(before, id), before.size).top) * 1000)
    : 0;
  const limit = error && p.id === 'vents' ? maxVents(next) : 0;
  const space = error && p.id === 'vents' ? ventClearance(next) : undefined;
  const resized = next.size.some((v, i) => before.size[i] !== v);
  return (
    <>
      <h2>确认本次修改</h2>
      <p>
        {resized && !isSolid(p)
          ? '修改整体尺寸，附属部件沿对应轴同步缩放。'
          : '只修改「' + p.name + '」，其余部件保持原样。'}
      </p>
      <div className="pm-diff">
        {Object.entries(changes(before, next, id)).map(([k, v]) => (
          <div key={k}>
            <span>{k}</span>
            <span>{v[0]}</span>→<b>{v[1]}</b>
          </div>
        ))}
      </div>
      {resized && isSolid(p) && (
        <p>调整后整体宽、高、深为 {next.size.map((v) => Number(v.toFixed(4))).join(' × ')} m。</p>
      )}
      {p.pitch && (
        <p>
          中心间距 {rounded(p.pitch * 1000)} mm · 上沿
          {delta === 0 ? '不变' : (delta > 0 ? '提高 ' : '下降 ') + Math.abs(delta) + ' mm'}
        </p>
      )}
      {error ? (
        <div className="pm-warn">
          <WarningCircle /> {error}
          {space && <p>保持当前间距还差 {space.missing} mm。</p>}
          <div className="pm-row">
            {limit > 0 && limit !== p.count && (
              <button onClick={() => revise(patchPart(next, id, { count: limit }))}>预览 {limit} 条</button>
            )}
            {space?.pitch && (
              <button onClick={() => revise(patchPart(next, id, { pitch: space.pitch }))}>
                预览间距 {rounded(space.pitch * 1000)} mm
              </button>
            )}
          </div>
        </div>
      ) : (
        <p className="pm-good">
          <Check /> 参数与空间检查通过
        </p>
      )}
      <p>{resized ? '应用前请重新复核占地。' : '整体尺寸、场景位置和仿真属性保持不变。'}</p>
      <div className="pm-row">
        <button onClick={discard}>放弃修改</button>
        <button className="pm-primary" disabled={!!error} onClick={accept}>
          接受修改
        </button>
      </div>
    </>
  );
}

export function Edit(
  props: Content & {
    pending?: Recipe;
    revise: (m?: Recipe) => void;
    accept: () => void;
    instruction: string;
    type: (s: string) => void;
    submit: () => void;
    remote: boolean;
    provider: string;
    setRemote: (v: boolean) => void;
    undo?: () => void;
    redo?: () => void;
    failed: () => void;
    reference: () => void;
  }
) {
  const {
    draft: { model, selection },
    image,
    pending,
    select,
    revise,
    instruction,
    type,
    submit,
    remote,
    provider,
    setRemote,
  } = props;
  const [original, setOriginal] = useState(false),
    [expanded, setExpanded] = useState(false);
  useEffect(() => {
    if (!expanded) return;
    const dismiss = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setExpanded(false);
      }
    };
    document.addEventListener('keydown', dismiss, true);
    return () => document.removeEventListener('keydown', dismiss, true);
  }, [expanded]);
  const [mobile, setMobile] = useState('parameters');
  useEffect(() => {
    setOriginal(false);
    if (pending) setMobile('parameters');
  }, [pending]);
  const rendered = pending && !original ? pending : model;
  const p = getPart(rendered, selection);
  function choose(id: string) {
    select(id);
    setMobile('parameters');
  }
  return (
    <div className="pm-edit" data-mobile={mobile} data-pending={!!pending}>
      <aside className="pm-panel pm-tree">
        <div className="pm-heading">
          <h2>部件</h2>
          <span>{model.parts.filter((v) => v.visible).length} 组</span>
        </div>
        <h3>{model.name}</h3>
        <fieldset disabled={!!pending}>
          <PartList {...props} draft={{ ...props.draft, model: rendered }} select={choose} />
        </fieldset>
        {image ? (
          <>
            <h3>参考照片</h3>
            <button className="pm-ref" onClick={() => setExpanded(true)} aria-label="放大参考照片">
              <ImageFrame image={image} />
              <MagnifyingGlassPlus />
            </button>
          </>
        ) : (
          <button className="pm-add" onClick={props.reference} disabled={!!pending}>
            补充参考图
          </button>
        )}
        {expanded && image && (
          <div className="pm-lightbox" onClick={() => setExpanded(false)}>
            <ImageFrame image={image} />
            <button autoFocus>关闭原图</button>
          </div>
        )}
      </aside>
      <div className="pm-main">
        <Viewer model={rendered} id={selection} onFailure={props.failed} pick={pending ? undefined : choose} />
        {!pending && (
          <div className="pm-undo">
            <button disabled={!props.undo} onClick={props.undo} aria-label="撤销部件修改">
              <ArrowCounterClockwise />
            </button>
            <button disabled={!props.redo} onClick={props.redo} aria-label="重做部件修改">
              <ArrowClockwise />
            </button>
          </div>
        )}
        <div className="pm-prompt">
          <div>
            <strong>
              <Sparkle weight="duotone" /> {p.name}
            </strong>
            {provider && !pending ? (
              <select
                value={remote ? 'remote' : 'local'}
                aria-label="指令处理方式"
                onChange={(e) => setRemote(e.target.value === 'remote')}
              >
                <option value="local">本机指令</option>
                <option value="remote">AI · {provider}</option>
              </select>
            ) : (
              <small>{pending ? '修改预览' : '本机指令'}</small>
            )}
          </div>
          <div>
            <input
              aria-label="修改指令"
              maxLength={400}
              value={instruction}
              disabled={!!pending || !p.visible}
              onChange={(e) => type(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) submit();
              }}
              placeholder={
                isSolid(p)
                  ? '例如，向前移动 20 毫米'
                  : p.pitch
                    ? '改成 12 条，保持间距，向上增加'
                    : '例如，改成蓝色金属'
              }
            />
            {pending ? (
              <button aria-pressed={original} onClick={() => setOriginal(!original)}>
                {original ? '查看修改' : '对比原模型'}
              </button>
            ) : (
              <button className="pm-primary" onClick={submit} disabled={!p.visible || !instruction.trim()}>
                预览修改 <ArrowUp />
              </button>
            )}
          </div>
        </div>
      </div>
      {!pending && (
        <div className="pm-mobile-tabs">
          <button aria-pressed={mobile === 'tree'} onClick={() => setMobile('tree')}>
            部件列表
          </button>
          <button aria-pressed={mobile === 'parameters'} onClick={() => setMobile('parameters')}>
            参数 · {p.name}
          </button>
        </div>
      )}
      <aside className="pm-panel pm-params" key={selection + !!pending}>
        {pending ? (
          <Review
            before={model}
            next={pending}
            id={selection}
            accept={props.accept}
            discard={() => revise()}
            revise={revise}
          />
        ) : (
          <Inspector {...props} />
        )}
      </aside>
    </div>
  );
}

export function Place({
  draft,
  update,
  doc,
  position,
  checked,
  confirm,
  failed,
}: Content & {
  doc: any;
  position: (p: Draft['placement']) => void;
  checked: boolean;
  confirm: (v: boolean) => void;
  failed: () => void;
}) {
  const [view, setView] = useState(false);
  const { model, placement: pos, target } = draft;
  const existing = target && doc.entities.find((e: any) => e.id === target);
  const keepRole = existing && !['obstacle', 'decoration'].includes(existing.kind);
  // Hiding an obstacle in the editor doesn't remove it from World.
  const neighbors = useMemo(
    () =>
      doc.entities.filter(
        (e: any) => e.id !== target && e.kind !== 'group' && (!e.hidden || e.kind === 'obstacle')
      ),
    [doc, target]
  );
  const side = doc.world.worldSize;
  const b = footprint(model, pos);
  const collision = pos.kind === 'obstacle';
  const overlap = neighbors.some((e: any) => {
    if (e.kind !== 'obstacle') return false;
    const box = footprint({ size: e.size } as Recipe, {
      x: e.position[0],
      z: e.position[2],
      rotation: e.rotation,
      kind: 'obstacle',
    });
    return b.x < box.x + box.w && b.x + b.w > box.x && b.y < box.y + box.h && b.y + b.h > box.y;
  });
  return (
    <div className="pm-place">
      <div className="pm-main">
        {view ? (
          <Viewer model={model} placement={pos} others={neighbors} onFailure={failed} />
        ) : (
          <MapView model={model} pos={pos} side={side} others={neighbors} change={position} fixed={!!target} />
        )}
        <div className="pm-view-toggle">
          <button aria-pressed={!view} onClick={() => setView(false)}>
            俯视
          </button>
          <button aria-pressed={view} onClick={() => setView(true)}>
            3D
          </button>
        </div>
        <div className="pm-row">
          <strong>{model.name}</strong>
          <span>
            {view ? '周边物体用外包框表示' : '箭头表示正面'} ·{' '}
            {collision ? '橙色线表示障碍范围' : keepRole ? '保留原仿真类型' : '仅作装饰'}
          </span>
        </div>
      </div>
      <aside className="pm-panel">
        <div className="pm-heading">
          <h2>放置与仿真</h2>
          <span>{templates[model.template]}</span>
        </div>
        <label>
          仿真类型
          <select
            disabled={!!target}
            aria-label="建模仿真类型"
            value={pos.kind}
            onChange={(e) => position({ ...pos, kind: e.target.value as typeof pos.kind })}
          >
            <option value="decoration">{keepRole ? '保留原仿真类型' : '装饰对象'}</option>
            <option value="obstacle">障碍设施</option>
          </select>
        </label>
        <p className={collision ? 'pm-warn' : ''}>
          {collision
            ? '将影响车辆通行，请复核实际尺寸与橙色占地。'
            : keepRole
              ? '只更新模型，保留已有仿真配置和任务引用。'
              : '仅显示外观，不影响车辆通行。'}
        </p>
        <h3>外形尺寸</h3>
        <Dimensions model={model} update={update} />
        <div className="pm-fields">
          {(['x', 'z'] as const).map((k) => (
            <Numeric
              key={k}
              label={'位置 ' + k.toUpperCase()}
              min={0}
              max={side}
              step={0.1}
              unit="m"
              value={pos[k]}
              disabled={!!target}
              onChange={(v) => position({ ...pos, [k]: v })}
            />
          ))}
        </div>
        <Numeric
          label="朝向"
          unit="°"
          value={(pos.rotation * 180) / Math.PI}
          min={-360}
          max={360}
          step={15}
          disabled={!!target}
          onChange={(v) => position({ ...pos, rotation: (v * Math.PI) / 180 })}
        />
        <p>
          {target ? '保留原位置和朝向' : '自动贴地'} · 占地 {b.w.toFixed(2)} × {b.h.toFixed(2)} m
        </p>
        {outside(model, pos, side) && <p className="pm-warn">超出地图边界，请调整位置或尺寸。</p>}
        {overlap && <p className="pm-warn">与已有障碍占地重叠，请检查位置。</p>}
        {collision && (
          <label className="pm-check">
            <input type="checkbox" checked={checked} onChange={(e) => confirm(e.target.checked)} />
            已核对实际尺寸与障碍占地
          </label>
        )}
      </aside>
    </div>
  );
}
