import {useCallback, useEffect, useLayoutEffect, useRef, useState} from 'react';
import {CaretRight, ChatText, Check} from '@phosphor-icons/react';

export const local=/^(localhost|127(?:\.\d+){3}|\[::1\])$/.test(location.hostname);
export const secure=location.protocol==='https:'||local&&location.protocol==='http:';

export function PromptPreview({parts}:{parts:string[]}){
  return <div className="mc-test-preview">
    <strong><ChatText size={16}/>发给 Agent</strong>
    <div>{parts[0]}</div>
    <details>
      <summary><CaretRight size={14}/><span>展开完整提示词</span><span>收起完整提示词</span></summary>
      <div>{parts.slice(1).join('\n')}</div>
    </details>
  </div>;
}

// Cards share the clipboard. Reserve it when the user clicks, before an
// asynchronous issue, lookup or handoff can race a later click.
let dismissCopy:(()=>void)|undefined;

export function usePromptCopy(){
  const manual=useRef<HTMLTextAreaElement>(null);
  const [fallback,setFallback]=useState('');
  const [copied,setCopied]=useState(false);
  const attempt=useRef(0);
  const clear=useCallback(()=>{attempt.current++;setCopied(false);setFallback('')},[]);
  useLayoutEffect(()=>()=>{
    attempt.current++;
    if(dismissCopy===clear)dismissCopy=undefined;
  },[clear]);
  useLayoutEffect(()=>{if(fallback){manual.current?.focus();manual.current?.select()}},[fallback]);
  useEffect(()=>{
    if(!copied)return;
    const timer=setTimeout(()=>setCopied(false),2300);
    return()=>clearTimeout(timer);
  },[copied]);
  function begin(){
    dismissCopy?.();
    dismissCopy=clear;
    const ticket=++attempt.current;
    return async(text:string)=>{
      if(ticket!==attempt.current)return;
      try{
        await navigator.clipboard.writeText(text);
        if(ticket===attempt.current)setCopied(true);
      }catch{
        if(ticket===attempt.current)setFallback(text);
      }
    }
  }
  const feedback=fallback?<div className="mc-test-manual">
    <p role="alert">浏览器未允许自动复制，请手动复制下方整段内容。</p>
    <textarea aria-label="手动复制提示词" readOnly autoComplete="off" spellCheck={false}
      ref={manual} value={fallback} onFocus={e=>e.target.select()}/>
    <button className="mc-connect-link" type="button" onClick={clear}>已复制，收起</button>
  </div>:copied?<p className="mc-connect-success" role="status"><Check size={16}/>已复制，请发给 Agent。</p>:null;
  return {begin,clear,feedback};
}
