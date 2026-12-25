import { resolveView } from '../ui/library.js';

// Use the same, project-scoped URLs in every launcher. Only the chrome changes.
// Recents in the library use stable tool IDs without storing project IDs.
export function learningTools({learnHref,marketHref}) {
  const tools=[];
  if(learnHref)tools.push({
    id:'play-learn',name:'Play & Learn',route:learnHref,icon:'board',color:'#17675d',
    keywords:'play and learn games simulator training lessons education workshop workbooks pdf business roofing estimating hiring sales inventory dispatch seo',
    description:'Practice 15 business challenges and eight games with lessons and workbooks.',
  });
  if(marketHref)tools.push({
    id:'market-campaign',name:'Market Campaign',route:marketHref,icon:'local',color:'#21588a',
    keywords:'market campaign territory map strategy simulation simulator game play competition rivals expansion strategies outlook cash reserve area experiment pilot 30-day local seo real estate home services',
    description:'Compete for local customers and grow your team in a private simulation.',
  });
  return tools;
}

export function trainingPage(req,reply,view,title,locals){
  if(resolveView(req.uiPrefs,req.uiLibraryMode)!=='app'){
    return reply.page(view,{...locals,title,classicTraining:true});
  }
  return reply.view(view,{...locals,classicTraining:false});
}
