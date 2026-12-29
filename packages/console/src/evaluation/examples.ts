import Bundle from '../../../scene-core/src/bundle.js';
import Routes from '../../../scene-core/src/training-routes.js';
import courtyard from '../../../../docs/agent-evaluation/example/courtyard.3dbox';
import warehouse from '../../../../docs/agent-evaluation/example/warehouse.3dbox';
import decision from '../../../../docs/agent-evaluation/example/courtyard.draft.json';
import overlap from '../../../../docs/agent-evaluation/example/warehouse.draft.json';
import routes from '../../../../docs/agent-evaluation/example/routes.draft.json';
import {catalogue,readDefinition} from './model';

export const examples={
  courtyard:{title:'庭院巡检',description:'按电量选择去向',scene:courtyard,definition:decision},
  warehouse:{title:'仓库协作',description:'双车同时清点',scene:warehouse,definition:overlap},
  routes:{title:'路线规划',description:'避开禁区再复查',scene:warehouse,definition:routes},
};
export type Example=keyof typeof examples;

export async function loadExample(key:Example){
  const {scene,definition}=examples[key];
  const {document}=await Bundle.importBundle(scene);
  // Verify the original release before giving the project its own ID.
  const draft=await readDefinition(definition,document,catalogue(document));
  return {document:Routes.fork(document),draft};
}
