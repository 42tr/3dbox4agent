import Runtime from '../../../scene-core/src/runtime.js';
import {sceneRequest} from '../scene-editor/storage';
import {api} from './api';
import {protocol} from './model';

type Run={run_id:string;objective:{type?:string}};

// The World archive contains poses and collision bounds, not authored meshes.
// Read only the version pinned by this run. A draft with the same scene ID
// may already have different sizes, GLBs or device hierarchies.
export async function surveyRuntime(run:Run,signal?:AbortSignal,evidence?:any){
  if(run.objective?.type!==protocol)return;
  try{
    const id=run.run_id;
    const proof=evidence??await api('/evaluations/v1/runs/'+encodeURIComponent(id)+'/evidence',undefined,signal);
    const source=proof.source_id,derived=proof.derived;
    if(proof.run_id!==id||!derived||!/^([a-f0-9]{64})$/.test(source))return;
    const path='/releases/'+source;
    let packet;
    if(derived.releaseId===source){
      packet=await sceneRequest(path+'/runtime',{signal});
    }else{
      // Preparing a derived version is read-only. It reuses the immutable
      // published plan, including any tasks added or removed for the exam.
      const release=await api('/evaluations/v1/releases/'+encodeURIComponent(proof.release_id),undefined,signal);
      if(release.draft?.release_id!==source||!release.draft.plan)return;
      const prepared=await sceneRequest(path+'/evaluation-runtime',{
        method:'POST',body:JSON.stringify(release.draft.plan),signal,
      });
      packet=prepared.runtime;
    }
    if(packet?.sceneId!==derived.sceneId||packet.releaseId!==derived.releaseId||packet.worldDigest!==derived.worldDigest)return;
    await Runtime.verifyRuntime(packet,(window as any).SandboxEngine,{staticOnly:true});
    return packet;
  }catch{
    // An archived run remains playable when Scene is offline or an older
    // version has no presentation metadata. Never substitute the latest draft.
    signal?.throwIfAborted();
  }
}

export function sceneReport(report:any,packet:any){
  if(!packet||report?.format==='3dbox-scene-run-report-v1')return report;
  const config=(report?.archive??report)?.config;
  if(config?.sceneId!==packet.sceneId)return report;
  const {sceneId,releaseId,worldDigest,compiler,requiredFeatures}=packet;
  return {format:'3dbox-scene-run-report-v1',sceneRuntime:packet,report,
    sceneRelease:{sceneId,releaseId,worldDigest,compiler,requiredFeatures,name:config.scene?.name}};
}
