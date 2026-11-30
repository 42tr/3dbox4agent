export type EvidenceStage = 'loaded'|'dropped'|'handoff'|'installed'|'self_test'|'verified';
export type EquipmentCommand = {
  objectId:string; orderId:string; operation:'execute'; stage:'deliver'|'repair'|'verify';
  taskId:string; assignmentId:number;
  workOperation?:'dock_pickup'|'load'|'dock_delivery'|'unload'|'handoff'|'diagnose'|'remove'|'install'|'self_test'|'repair'|'verify';
};
export type EquipmentReceipt = EquipmentCommand & {
  agentId:string; requestId:string; submittedTick:number; updatedTick?:number; reason?:string;
  status:'pending'|'accepted'|'completed'|'cancelled'|'failed'|'rejected';
};
export type EquipmentAssignment = Omit<EquipmentCommand,'operation'> & {
  readiness:'ready'|'out_of_reach'|'busy'|'blocked'; reason?:string;
  withinReach?:boolean; waypoint?:number[]|null; approachPoint?:number[]|null;
  handover?:{previousAssignmentId:number; interruptedTick:number; reason:'task_revoked'|'device_fault'|'low_energy_replan'|'energy_depleted'};
};
type ObservedTask = {
  id:string; withinReach?:boolean; phase?:string|null; waypoint?:number[]|null; approachPoint?:number[]|null;
  workOperation?:{operation:string;reason:string|null}|null;
};
export type MaintenanceOrder = {
  version:1; id:string; equipmentId:string; partId:string; batchId:string;
  status:'in_progress'|'awaiting_verification'|'accepted'|'incomplete_evidence';
  consumedQuantity:number; partLocation:string; equipmentCondition:string;
  commands?:EquipmentReceipt[];
  evidence:{stage:EvidenceStage;tick:number;seq:number|null;agentId:string;agentName:string;taskId:string;requestId?:string}[];
};
export function maintenanceOrder(world:any):MaintenanceOrder|null;
export function equipmentCommands(world:any,actorId:string,assignedTasks?:ObservedTask[]):EquipmentCommand[];
export function equipmentCommandView(world:any,actorId:string,assignedTasks?:ObservedTask[],nearby?:{role:string;x:number;y:number;z?:number}[]):{
  tick:number; executionMode:string; assignments:EquipmentAssignment[]; available:EquipmentCommand[]; commands:EquipmentReceipt[];
};
export function commandReceipts(world:any,events:any[]):EquipmentReceipt[];
export function validCommandHistory(world:any):boolean;
export const order:Readonly<Pick<MaintenanceOrder,'id'|'equipmentId'|'partId'|'batchId'>>;
export function orderDefinitions(sceneId:string):(typeof order & {tasks:{deliver:string;repair:string;verify:string}})[];
export type CompetingOrder = Omit<MaintenanceOrder,'status'> & {
  status:MaintenanceOrder['status']|'awaiting_stock'|'awaiting_vehicle';
  verificationTaskId:string; priority:number; readyTick:number|null; firstDispatchTick:number|null; waitTicks:number|null;
  blockedBy:('vehicle'|'spare_part')[];
};
export type MaintenanceContention = {
  version:1; availableKits:number; consumedQuantity:number; kitOwnerOrderId:string|null;
  stockExhausted:boolean; orders:CompetingOrder[];
  replenishment?:{tick:number; batchId:string; orderId:string; quantity:number; stockoutSeq:number};
};
export function maintenanceContention(world:any):MaintenanceContention|null;
export function createRestockedBranch<T extends {sceneId:string;events:unknown[];tasks:unknown[]}>(world:T):T|null;
export function validRestockHistory(world:any):boolean;
