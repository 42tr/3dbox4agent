export type TrainingScoring={format:string;id:string;collisionPenaltySeconds:number};
export type TrainingScore={format:string;ruleId:string;collisionPenaltySeconds:number;rawSeconds:number;collisions:number;penaltySeconds:number;adjustedSeconds:number;completed:boolean};
export type DroneParameters={radius:number;maxSpeed:number;maxAcceleration:number;maxYawRate:number};
export type DraftGate={id:string;center:number[];yawDegrees:number;clearance:number[]};
export type CourseDraft={navigation?:string;flightModel?:string;sensors?:any;difficulty?:string;scoring?:TrainingScoring;format:string;scene?:any;id:string;name:string;sourceAssetSha256:string;drone:DroneParameters;spawn:number[];headingDegrees:number;takeoffHeight:number;timeLimitSeconds:number;countdownSeconds:number;sequence:string[];gates:DraftGate[]};
export type TrainingCourse={navigation?:string;flightModel?:string;sensors?:any;difficulty?:string;scoring?:TrainingScoring;format:string;sceneDocument?:any;finish?:{center:number[];radius:number;entityId:string};id:string;name:string;version:number;source:{assetSha256:string};sequence:string[];gates:{id:string;sourceEntityId?:string;name:string;shape:string;center:number[];normal:number[];inner:number[];band:number;thickness:number}[];drone:DroneParameters;spawn:number[];spawnYaw?:number;timeLimitSeconds:number;takeoffHeight:number;countdownSeconds:number;editableDraft?:CourseDraft};
export type CourseReference={id:string;version:number};
export type CourseRecord={id:string;version:number;revision:number;courseHash:string;draft:CourseDraft;course:TrainingCourse};
export type BaselineCheck={available:boolean;reason?:string;elapsed?:number};

// Scene courses carry a complete project. Hall courses store gate coordinates directly.
export type FlightDraft = CourseDraft | ReturnType<typeof import('../../world/src/drone-training/scene-course').activeDraft>;
