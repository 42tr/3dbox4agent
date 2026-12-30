import exploration from '../../control/schemas/garden-exploration.v1.json';

export const mazeLevels=exploration.difficulties;
export type MazeLevel=typeof mazeLevels[number];
export const mazeLevel=(id?:string)=>mazeLevels.find(level=>level.id===(id??'easy'));
export const mazeSize=(level:MazeLevel)=>level.side+'×'+level.side;
export const mazePitch=(level:MazeLevel)=>240/(level.side-1);
export function mazeDescription(level:MazeLevel){
  const metres=mazePitch(level);
  return level.name+'难度，'+mazeSize(level)+' 格。走一整格为 '+metres+' 米，半格为 '+metres/2+' 米。';
}
