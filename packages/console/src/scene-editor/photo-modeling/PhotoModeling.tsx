import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowRight, Check, Crop as CropIcon, Eraser, SpinnerGap, X } from '@phosphor-icons/react';
import {
  ask,
  decodePhoto,
  fitPhoto,
  fromVision,
  full,
  selection,
  serviceInfo,
  type Detection,
  type Photo,
  type Rect,
} from './analysis';
import {
  firstVisibleId,
  initialPlacement,
  issue,
  templates,
  type Draft,
  type Recipe,
  type Template,
} from './model';
import { suggest } from './instructions';
import {
  checkTarget,
  definition,
  editDraft,
  outside,
  prepareUpdate,
  readProgress,
  saveProgress,
  type Progress,
} from './project';
import { assetBytes } from '../storage';
import { Crop, Start, TemplatePicker } from './widgets';
import { Edit, Identify, Place } from './screens';
import css from './photo.css';

type Stage = 'start' | 'template' | 'crop' | Progress['step'];
export type Launch = { file?: File; at?: number[]; edit?: Draft };
type Props = {
  doc: any;
  launch: Launch;
  close: () => void;
  apply: (id: string, next: any) => void;
};
const steps = ['识别部件', '编辑模型', '放入场景'];
const isAbort = (e: unknown) => e instanceof DOMException && e.name === 'AbortError';
function message(e: unknown) {
  return (e as Error)?.message || '处理失败，请重试。';
}
function saved(id: string) {
  try {
    return readProgress(id);
  } catch {
    return null;
  }
}
function available(doc: any, progress: Progress) {
  try {
    checkTarget(doc, progress.draft);
    return true;
  } catch {
    return false;
  }
}

export function PhotoModeling({ doc, launch, close, apply }: Props) {
  const dialog = useRef<HTMLDialogElement>(null),
    picker = useRef<HTMLInputElement>(null);
  const [progress] = useState(() => saved(doc.id));
  const [resuming, setResuming] = useState(!!progress && !launch.edit);
  const [resumed, setResumed] = useState(false);
  const drop = useRef(launch.file);
  const [exit, setExit] = useState(false),
    [overwrite, setOverwrite] = useState(false);
  const [stage, setStage] = useState<Stage>(launch.edit ? 'edit' : 'start');
  const [draft, setDraft] = useState<Draft | undefined>(launch.edit);
  const [history, push] = useState<{ past: Recipe[]; future: Recipe[] }>({ past: [], future: [] });
  const [dirty, setDirty] = useState(false);
  const [checked, confirm] = useState(false);
  const [webgl, setWebgl] = useState(true);
  const [photo, setPhoto] = useState<Photo>();
  const [rect, setRect] = useState(full),
    [masks, setMasks] = useState<Rect[]>([]),
    [masking, setMasking] = useState(false);
  const [image, setImage] = useState<HTMLCanvasElement>();
  const reference = useRef(false);
  const [provider, connect] = useState({ label: '', reason: '正在检查 AI 服务…' });
  const [remote, setRemote] = useState(false),
    [local, setLocal] = useState(true);
  const [matched, setMatched] = useState<Detection[]>([]);
  const [category, choose] = useState<Template>('cabinet');
  const [mode, setMode] = useState<'auto' | 'assembly'>('auto');
  const [subject, setSubject] = useState('');
  const [error, problem] = useState('');
  const [busy, setBusy] = useState(''),
    operation = useRef<AbortController | null>(null);
  const [pending, revise] = useState<Recipe>(),
    [instruction, type] = useState('');
  const loading = !!busy;
  const modal = stage === 'start' || stage === 'template' || resuming;
  const focusStep = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  const scene = useRef(doc);
  const stale = scene.current !== doc;
  const invalid = draft ? issue(draft.model) : '';
  const point = draft?.placement;
  const obstacle = point?.kind === 'obstacle';
  const openStage = (next: Stage) => {
    setStage(next);
    problem('');
    confirm(false);
  };
  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => {
      el.close();
      operation.current?.abort();
    };
  }, []);
  useEffect(() => {
    const c = new AbortController();
    // Discover availability without switching a local workflow to a remote
    // provider after the user has already selected their photo or template.
    serviceInfo(c.signal)
      .then((info) => {
        if (!c.signal.aborted) connect(info);
      })
      .catch(() => {});
    return () => c.abort();
  }, []);
  useEffect(() => {
    if (!resuming && drop.current && !launch.edit && !draft) {
      void load(drop.current, false);
      drop.current = undefined;
    }
  }, [resuming]);
  useLayoutEffect(() => {
    focusStep.current?.focus({ preventScroll: true });
  }, [stage, resuming, exit, loading, !!pending]);
  function cancel() {
    operation.current?.abort();
    operation.current = null;
    setBusy('');
  }
  async function run(title: string, fn: (signal: AbortSignal) => Promise<void>) {
    if (operation.current) return;
    problem('');
    setBusy(title);
    const c = new AbortController();
    operation.current = c;
    try {
      await fn(c.signal);
    } catch (e) {
      if (!c.signal.aborted && !isAbort(e)) problem(message(e));
    } finally {
      if (operation.current === c) {
        operation.current = null;
        setBusy('');
      }
    }
  }
  function choosePhoto(asReference = false) {
    reference.current = asReference;
    picker.current?.click();
  }
  async function load(file: File, asReference: boolean) {
    await run('正在读取照片', async (signal) => {
      const loaded = await decodePhoto(file);
      signal.throwIfAborted();
      if (asReference) {
        setImage(loaded.image);
        return;
      }
      setPhoto(loaded);
      setSubject('');
      setRect(full);
      setMasks([]);
      setMasking(false);
      openStage('crop');
    });
  }
  function begin(model: Recipe, step: Progress['step']) {
    setDraft({
      model,
      selection: firstVisibleId(model),
      placement: initialPlacement(doc.world.worldSize, launch.at),
    });
    setDirty(true);
    push({ past: [], future: [] });
    type('');
    revise(undefined);
    openStage(step);
  }
  async function analyze() {
    const useAI = remote && !!provider.label;
    await run(useAI ? '正在识别部件' : '正在本机匹配模板', async (signal) => {
      const area = selection(photo!.image, rect, masks);
      const result = useAI
        ? {
            model: fromVision(
              await ask(
                {
                  action: 'analyze',
                  mode,
                  subject: subject.trim(),
                  image: area.toDataURL('image/jpeg', 0.9),
                },
                signal
              ),
              mode
            ),
            matched: [],
          }
        : fitPhoto(category, area);
      signal.throwIfAborted();
      setImage(area);
      setLocal(!useAI);
      setMatched(result.matched);
      begin(result.model, 'identify');
    });
  }
  function update(model: Recipe, selection = draft!.selection) {
    if (!draft || pending || loading) return;
    if (draft.selection !== selection) type('');
    push({ past: [...history.past.slice(-39), draft.model], future: [] });
    setDraft({ ...draft, model, selection });
    setDirty(true);
    problem('');
    confirm(false);
  }
  function travel(back: boolean) {
    if (!draft || pending || loading) return;
    const { past, future } = history,
      stack = back ? past : future,
      model = stack[stack.length - 1];
    if (!model) return;
    push(
      back
        ? { past: past.slice(0, -1), future: [...future, draft.model] }
        : { past: [...past, draft.model], future: future.slice(0, -1) }
    );
    const selection = model.parts.some((p) => p.id === draft.selection) ? draft.selection : firstVisibleId(model);
    if (draft.selection !== selection) type('');
    setDraft({ ...draft, model, selection });
    confirm(false);
    problem('');
    setDirty(true);
  }
  function submit() {
    if (!draft || pending || !instruction.trim()) return;
    void run('正在生成修改预览', async (signal) => {
      const change = await suggest(draft.model, draft.selection, instruction, remote && !!provider.label, signal);
      signal.throwIfAborted();
      revise(change);
    });
  }
  function accept() {
    if (!pending || !draft || issue(pending)) return;
    push({ past: [...history.past.slice(-39), draft.model], future: [] });
    setDraft({ ...draft, model: pending });
    revise(undefined);
    setDirty(true);
    type('');
    problem('');
    confirm(false);
  }
  function save() {
    if (!draft) return;
    const step = stage === 'place' || stage === 'identify' ? stage : 'edit';
    if (progress && !resumed && !overwrite) {
      setOverwrite(true);
      return;
    }
    try {
      saveProgress(doc.id, { draft, step, local, savedAt: new Date().toISOString() }, progress?.savedAt ?? null);
      close();
    } catch (e) {
      problem('无法保存本机草稿，请检查存储权限或空间。' + message(e));
    }
  }
  function requestClose() {
    if (loading) {
      if (busy !== '正在写入场景') cancel();
      return;
    }
    if (exit) {
      setExit(false);
      setOverwrite(false);
      problem('');
      return;
    }
    if (pending) {
      problem('请先接受或放弃本次修改。');
      return;
    }
    if (!resuming && dirty && draft) {
      setExit(true);
      problem('');
      return;
    }
    close();
  }
  function resume(copy = false) {
    if (!progress) return;
    const current = progress.draft;
    const next = copy
      ? { model: current.model, selection: current.selection, placement: initialPlacement(doc.world.worldSize) }
      : current;
    setLocal(progress.local);
    setDraft(next);
    setResuming(false);
    setResumed(true);
    setDirty(true);
    openStage(copy ? 'edit' : progress.step);
  }
  function reload() {
    const entity = doc.entities.find((v: any) => v.id === progress?.draft.target);
    if (!entity?.assetId || entity.visual || entity.importSource) return;
    void run('正在加载当前版本', async (signal) => {
      const model = definition(await assetBytes(entity.assetId));
      signal.throwIfAborted();
      if (!model) throw Error('当前对象没有可编辑的参数。');
      setDraft(editDraft(entity, model));
      setResuming(false);
      openStage('edit');
    });
  }
  const target = draft?.target ? doc.entities.find((e: any) => e.id === draft.target) : undefined;
  const resized = !!target && draft!.model.size.some((n, i) => n !== target.size[i]);
  const canDirect = target && !obstacle && !resized && stage === 'edit';
  function finish() {
    if (!draft || pending || loading || stale) return;
    if (stage !== 'identify' && invalid) return;
    if (stage === 'identify') {
      openStage('edit');
      return;
    }
    if (stage === 'edit' && !canDirect) {
      openStage('place');
      return;
    }
    if (obstacle && (!checked || !webgl)) return;
    void run('正在写入场景', async (signal) => {
      const { id, next } = await prepareUpdate(doc, draft);
      signal.throwIfAborted();
      apply(id, next);
      if (resumed) {
        try {
          saveProgress(doc.id, null, progress?.savedAt ?? null);
        } catch {
          /* A newer draft in another tab must survive. */
        }
      }
    });
  }
  const content = draft && {
    draft,
    image,
    update,
    problem,
    select: (id: string) => {
      if (pending || loading) return;
      if (draft.selection !== id) {
        setDraft({ ...draft, selection: id });
        type('');
        problem('');
      }
    },
  };
  const step = stage === 'edit' ? 1 : stage === 'place' ? 2 : 0;
  const hasPhoto = photo && stage === 'crop';
  const conflict = resuming && progress && !available(doc, progress);
  const hint = stale
    ? '当前场景已更改，请保存建模草稿后重新打开。'
    : !webgl && obstacle
      ? '三维预览不可用，无法确认障碍。请先保存草稿或切换为装饰。'
      : pending
        ? '请先接受或放弃修改。'
        : stage === 'crop'
          ? draft
            ? '重新分析会替换当前部件及修改，可先返回识别结果。'
            : remote
              ? '发送遮盖后的选区、建模方式和填写的主体名称。'
              : '本机处理，照片不会上传。'
          : stage === 'identify'
            ? '可在下一步校正单个部件。'
            : stage === 'edit'
              ? draft?.target
                ? '仅更新当前实例，保留位置和任务引用。'
                : '修改仅在预览中生效。'
              : '应用后可在场景编辑器整体撤销。';
  return (
    <dialog
      ref={dialog}
      className="pm"
      data-small={modal}
      aria-label="照片建模"
      onCancel={(e) => {
        e.preventDefault();
        requestClose();
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Escape' && !(e.target as HTMLElement).closest('input[type=color]')) {
          e.preventDefault();
          requestClose();
        }
        if (
          stage === 'edit' &&
          !exit &&
          !resuming &&
          !pending &&
          (e.ctrlKey || e.metaKey) &&
          e.key.toLowerCase() === 'z' &&
          !(e.target as HTMLElement).closest('input,select')
        ) {
          e.preventDefault();
          travel(!e.shiftKey);
        }
      }}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        if (resuming || exit || loading || !['start', 'crop'].includes(stage)) return;
        if (e.dataTransfer.files.length !== 1) {
          problem('每次请只选择一张照片。');
          return;
        }
        void load(e.dataTransfer.files[0], false);
      }}
    >
      <style>{css}</style>
      <input
        type="file"
        ref={picker}
        hidden
        data-photo="select"
        accept="image/png,image/jpeg,.jpg,.jpeg,.png"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (file) void load(file, reference.current);
        }}
      />
      <div className="pm-workflow" inert={loading || exit}>
        <header tabIndex={-1} ref={focusStep}>
          {!modal && <span className="pm-brand">3DBox</span>}
          <strong>{draft?.target ? '编辑部件' : '照片建模'}</strong>
          <span className="pm-breadcrumb">/　{doc.name}</span>
          <button onClick={requestClose} aria-label="返回场景编辑器">
            <span>返回编辑器</span>
            <X size={18} />
          </button>
        </header>
        {resuming && progress ? (
          <>
            <div className="pm-modal-body">
              <h2>{conflict ? '原对象已被修改或移除' : '继续上次编辑？'}</h2>
              <p>
                {progress.draft.model.name} · {new Date(progress.savedAt).toLocaleString()} · 仅保存在本机
              </p>
              <p>
                {conflict
                  ? '旧版本不能直接覆盖当前对象。可将修改另存为新对象，重新确认位置。'
                  : '可恢复部件参数，原照片未保留。新建不会立即覆盖这份草稿。'}
              </p>
              {error && (
                <p role="alert" className="pm-error">
                  {error}
                </p>
              )}
            </div>
            <footer>
              <button onClick={() => setResuming(false)}>新建模型</button>
              {conflict && doc.entities.some((e: any) => e.id === progress.draft.target && e.assetId) && (
                <button onClick={reload}>重新加载当前对象</button>
              )}
              <button className="pm-primary" onClick={() => resume(!!conflict)}>
                {conflict ? '另存为新对象' : '继续编辑'}
              </button>
            </footer>
          </>
        ) : stage === 'start' ? (
          <Start choose={() => choosePhoto()} manual={() => openStage('template')} error={error} />
        ) : stage === 'template' ? (
          <TemplatePicker
            back={() => openStage(draft ? 'identify' : photo ? 'crop' : 'start')}
            start={(m) => {
              setImage(undefined);
              setPhoto(undefined);
              setLocal(true);
              setRemote(false);
              begin(m, 'edit');
            }}
          />
        ) : (
          <>
            <div className="pm-steps">
              {steps.map((s, i) => (
                <span key={s} aria-current={i === step ? 'step' : undefined} data-done={i < step}>
                  <b>{i < step ? <Check /> : i + 1}</b>
                  {s}
                </span>
              ))}
            </div>
            {hasPhoto ? (
              <div className="pm-identify">
                <div className="pm-main">
                  <div className="pm-photo-area">
                    <Crop
                      image={photo.image}
                      rect={rect}
                      setRect={setRect}
                      masks={masks}
                      setMasks={setMasks}
                      masking={masking}
                    />
                  </div>
                  <div className="pm-row">
                    <button onClick={() => choosePhoto()}>更换照片</button>
                    <button aria-pressed={masking} onClick={() => setMasking(!masking)}>
                      <Eraser />
                      {masking ? '完成遮盖' : '遮盖信息'}
                    </button>
                    {masks.length > 0 && <button onClick={() => setMasks(masks.slice(0, -1))}>撤销遮盖</button>}
                    <button
                      onClick={() => {
                        setRect(full);
                        setMasking(false);
                      }}
                    >
                      <CropIcon />
                      重置选区
                    </button>
                  </div>
                </div>
                <aside className="pm-panel">
                  <h2>确认分析范围</h2>
                  <p>
                    {photo.name} · {(photo.bytes / 1048576).toFixed(1)} MiB
                  </p>
                  <p>
                    {masking
                      ? '在图片上拖出矩形，遮盖编号、工牌等敏感信息。'
                      : '拖动四角或重新框选，紧贴单个物体的外轮廓。背景过多会影响比例和部件匹配。'}
                  </p>
                  <h3>图片处理</h3>
                  <label>
                    处理方式
                    <select
                      aria-label="处理方式"
                      value={remote ? 'ai' : 'local'}
                      onChange={(e) => {
                        problem('');
                        setRemote(e.target.value === 'ai');
                      }}
                    >
                      <option value="local">本机 · 颜色和比例匹配</option>
                      {provider.label && <option value="ai">AI · {provider.label}</option>}
                    </select>
                  </label>
                  {remote ? (
                    <>
                      <label>
                        建模方式
                        <select
                          aria-label="建模方式"
                          value={mode}
                          onChange={(e) => {
                            problem('');
                            setMode(e.target.value === 'assembly' ? 'assembly' : 'auto');
                          }}
                        >
                          <option value="auto">自动识别</option>
                          <option value="assembly">通用物体 · 拆分可编辑部件</option>
                        </select>
                      </label>
                      <label>
                        主体名称（选填）
                        <input
                          aria-label="主体名称"
                          placeholder="如左侧的叉车"
                          maxLength={80}
                          value={subject}
                          onChange={(e) => {
                            setSubject(e.target.value);
                            problem('');
                          }}
                        />
                      </label>
                      <p>
                        {mode === 'auto'
                          ? '优先匹配箱柜、集装箱或罐体，其他物体自动拆分成可编辑部件。'
                          : '用几何体拼出一个物体。可分别调整每个部件的形状、尺寸、位置和角度。'}
                      </p>
                      <p className="pm-warn">将发送选区和主体名称至 {provider.label}，请先遮盖敏感信息。</p>
                    </>
                  ) : (
                    <>
                      <label>
                        参考模板
                        <select
                          aria-label="参考模板"
                          value={category}
                          onChange={(e) => choose(e.target.value as Template)}
                        >
                          {Object.entries(templates).map(([k, v]) => (
                            <option key={k} value={k}>
                              {v}
                            </option>
                          ))}
                        </select>
                      </label>
                      <p>
                        {provider.label ? '椅子、货架等物体可切换到 AI 自动拆分部件。' : provider.reason}{' '}
                        本机模式按选区宽高比估算正面尺寸。
                        {category === 'assembly'
                          ? '从一个长方体开始，手动添加和调整部件。'
                          : category === 'cabinet'
                            ? '正面拍摄便于匹配控制面板、把手和散热栅。'
                            : '部件结构由所选模板提供。'}
                      </p>
                    </>
                  )}
                  <p className="pm-good">
                    ✓ 移除照片元数据
                    <br />✓ 原图不随工程保存
                  </p>
                  <button onClick={() => openStage('template')}>从参数模板开始</button>
                </aside>
              </div>
            ) : content && stage === 'identify' ? (
              <Identify
                {...content}
                local={local}
                matched={matched}
                replace={() => choosePhoto()}
                template={() => openStage('template')}
              />
            ) : content && stage === 'edit' ? (
              <Edit
                {...content}
                pending={pending}
                revise={(m) => {
                  problem('');
                  revise(m);
                }}
                accept={accept}
                instruction={instruction}
                type={type}
                submit={submit}
                remote={remote}
                provider={provider.label}
                setRemote={setRemote}
                undo={history.past.length ? () => travel(true) : undefined}
                redo={history.future.length ? () => travel(false) : undefined}
                failed={() => setWebgl(false)}
                reference={() => choosePhoto(true)}
              />
            ) : content && stage === 'place' ? (
              <Place
                {...content}
                doc={doc}
                position={(placement) => {
                  setDraft({ ...content.draft, placement });
                  confirm(false);
                  setDirty(true);
                  problem('');
                }}
                checked={checked}
                confirm={confirm}
                failed={() => setWebgl(false)}
              />
            ) : null}
            <footer>
              <span className={error || (!hasPhoto && invalid) ? 'pm-error' : ''} role="status">
                {error || (!hasPhoto && invalid) || hint}
              </span>
              {!pending && (
                <>
                  <button
                    onClick={() => {
                      if (stage === 'place') openStage('edit');
                      else if (stage === 'edit' && photo && !draft?.target) openStage('identify');
                      else if (stage === 'identify' && photo) openStage('crop');
                      else if (stage === 'crop') {
                        if (draft) openStage('identify');
                        else {
                          setPhoto(undefined);
                          openStage('start');
                        }
                      } else requestClose();
                    }}
                  >
                    {stage === 'place' || (stage === 'edit' && photo && !draft?.target) || stage === 'identify'
                      ? '上一步'
                      : stage === 'crop'
                        ? draft
                          ? '返回识别结果'
                          : '重新选择'
                        : '退出'}
                  </button>
                  {hasPhoto ? (
                    <button className="pm-primary" onClick={analyze}>
                      {remote ? '分析选区' : '本机匹配'}
                    </button>
                  ) : (
                    <button
                      className="pm-primary"
                      disabled={
                        stale ||
                        (stage !== 'identify' && !!invalid) ||
                        (stage === 'place' &&
                          ((obstacle && (!checked || !webgl)) ||
                            (!!draft && outside(draft.model, draft.placement, doc.world.worldSize))))
                      }
                      onClick={finish}
                    >
                      {stage === 'identify'
                        ? '生成可编辑模型'
                        : stage === 'edit' && !canDirect
                          ? '放入场景'
                          : draft?.target
                            ? '更新当前对象'
                            : '应用到草稿'}
                      <ArrowRight />
                    </button>
                  )}
                </>
              )}
            </footer>
          </>
        )}
      </div>
      {(exit || loading) && (
        <div className="pm-overlay">
          <div role="alertdialog" aria-label={loading ? busy : '退出建模'}>
            {loading ? (
              <>
                <h2>
                  <SpinnerGap className="pm-spin" /> {busy}
                </h2>
                <p>
                  {remote && (busy === '正在识别部件' || busy === '正在生成修改预览')
                    ? '正在请求 ' + provider.label + '。取消会停止等待，已发送的内容无法撤回。'
                    : '当前场景尚未改动。'}
                </p>
                {busy !== '正在写入场景' && (
                  <button autoFocus onClick={cancel}>
                    取消处理
                  </button>
                )}
              </>
            ) : (
              <>
                <h2>{overwrite ? '替换上次的建模草稿？' : '保留这次建模进度？'}</h2>
                <p>
                  {overwrite
                    ? '每个工程保留一份本机草稿。继续保存将覆盖上一份。'
                    : '仅保存本机部件参数和编辑步骤。原图不会保存，当前场景保持不变。'}
                </p>
                {error && (
                  <p role="alert" className="pm-error">
                    {error}
                  </p>
                )}
                <div className="pm-row">
                  <button autoFocus onClick={requestClose}>
                    继续编辑
                  </button>
                  <button onClick={close}>放弃更改</button>
                  <button className="pm-primary" onClick={save}>
                    {overwrite ? '确认替换' : '保存草稿并退出'}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </dialog>
  );
}
