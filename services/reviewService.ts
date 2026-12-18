/** Regras de negócio de avaliações (reviews) + anti-fraude + sentimento + push + e-mail. */
import type { Database } from 'sqlite';
import { getDb, findEmpresa } from '../lib/db.js';
import { gerarRespostaReview, gerarTagsSemanticas, analisarSentimento, aiConfigured } from '../groqService.js';
import { planTemIA, getFeedbackLimit, contarReviewsMes, assertEmpresaTokenQuota } from '../lib/quota.js';
import { assertNotHoneypot, checkDbRateByIp, checkDuplicateComment, checkMemoryRate, checkOneComplaintOnly, checkOneFeedbackOnly,  hashIp, softFraudFlags, ReviewFraudError } from '../lib/reviewFraud.js';
import { notifyCrisisReview } from '../lib/push.js';
import { normalizarWhatsapp, linkWhatsapp } from '../lib/whatsapp.js';
import { notificarCriticaPrivada, notificarAlertaCrise } from '../lib/notifications.js';
import { normalizeLocale } from '../lib/locale.js';
import { invalidateCompanyReviewsCache } from './companyReviewsCache.js';
import { requireReviewSchema } from '../lib/migrations.js';
import { abrirPendenciaAvaliacao } from './whatsappOfficial.js';
import { scheduleProactiveOutreach } from './dotProactiveOutreach.js';
import { writeReviewUrl, parsePlaceId } from './googleReviews.js';
export type ReviewInput={name?:string;comment?:string;rating:number;empresa_id?:string;empresa_ref?:string;website?:string;is_test?:boolean;company_self?:boolean;ip?:string;client_whatsapp?:string;locale?:string;unidade_id?:string;proactive_consent?:boolean};
export type ReviewResult={success:true;id:number|undefined;ai:boolean;is_test?:boolean;sentiment?:string;ai_skipped_quota?:boolean;locale?:string;whatsapp_empresa_url?:string|null;whatsapp_mensagem?:string|null;google_review_url:string|null;recuperacao_whatsapp:boolean;whatsapp_aviso:string|null;pendencia_id?:string|null};
/** Aviso educado de WhatsApp: somente notas 1-3 (ordem Lucas 2026-12-17);
 * 4-5 redirecionam ao Google no front. WhatsApp sempre opcional. */
export const WHATSAPP_AVISO='Sentimos muito pela experiência. Se puder, chame a empresa no WhatsApp para tentarmos resolver antes. É opcional e não muda nada na sua avaliação no Google.';
/** Mensagem pre-preenchida cliente->empresa (notas 1-3):
 * sem nota, sem comentario e sem tom de insatisfacao. */
export function mensagemWhatsappAviso(nomeEmpresa?:string):string{
  const empresa=(nomeEmpresa||'vocês').trim();
  return `Olá, ${empresa}! Acabei de registrar um feedback pelo link de avaliação e gostaria de conversar, se possível. Obrigado!`;
}
/** Google sempre no retorno; aviso/link WhatsApp só 1–3 (recuperação). */
export function reviewOutcome(rating:number,googleReviewUrl:string|null,empresaWpp?:string|null,nomeEmpresa?:string):{google_review_url:string|null;recuperacao_whatsapp:boolean;whatsapp_aviso:string|null;whatsapp_empresa_url:string|null;whatsapp_mensagem:string|null}{
  const aviso=rating<=3;
  const whatsapp_mensagem=aviso&&empresaWpp?mensagemWhatsappAviso(nomeEmpresa):null;
  return{google_review_url:googleReviewUrl,recuperacao_whatsapp:aviso,whatsapp_aviso:aviso?WHATSAPP_AVISO:null,whatsapp_empresa_url:whatsapp_mensagem&&empresaWpp?linkWhatsapp(empresaWpp,whatsapp_mensagem):null,whatsapp_mensagem};
}
export class ReviewNotFoundError extends Error{status=404;constructor(message='Empresa não encontrada.'){super(message);this.name='ReviewNotFoundError';}}
export class ReviewQuotaError extends Error{status=429;constructor(message:string){super(message);this.name='ReviewQuotaError';}}
export class ReviewValidationError extends Error{status=400;constructor(message:string){super(message);this.name='ReviewValidationError';}}
export {ReviewFraudError};
async function emailDaEmpresa(db:Database,empresaId:string):Promise<string|null>{try{const row=await db.get(`SELECT email FROM usuarios WHERE empresa_id=? AND email IS NOT NULL AND email!='' LIMIT 1`,[empresaId]);return row?.email?String(row.email):null;}catch{return null;}}
function limitarRespostaIA(texto:string,maxFrases=3,maxTokens=180):string{let text=String(texto||'').replace(/\s+/g,' ').trim();if(!text)return '';const frases=text.match(/[^.!?。！？]+[.!?。！？]+|[^.!?。！？]+$/g)||[text];text=frases.slice(0,maxFrases).join(' ').trim();const words=text.split(/\s+/).filter(Boolean);while(words.length>1&&Math.ceil(words.join(' ').length/4)>maxTokens)words.pop();text=words.join(' ').trim();if(text&&!/[.!?。！？]$/.test(text))text+='.';return text;}
export async function criarReview(input:ReviewInput,db:Database=getDb()):Promise<ReviewResult>{
  // Sem DDL e sem catch: schema incompleto falha explicitamente.
  await requireReviewSchema(db);
  assertNotHoneypot(input.website);
  const name=input.name?String(input.name).slice(0,100):'';
  const comment=input.comment?String(input.comment).slice(0,500):'';
  const rating=Number(input.rating);
  if(!Number.isInteger(rating)||rating<1||rating>5)throw new ReviewValidationError('Nota inválida. Use uma nota de 1 a 5.');
  const empresaRef=String(input.empresa_id||input.empresa_ref||'').slice(0,100);
  const isTest=Boolean(input.is_test); const companySelf=Boolean(input.company_self);
  const ip=input.ip||'0.0.0.0';
  const ipHash=hashIp(ip);
  const locale=normalizeLocale(input.locale);
  // Consentimento proativo explicito: so vale p/ nota <=3 com WhatsApp
  // informado (sem numero nao ha contato a consentir). Gate do Dot
  // segue desligado por padrao; consentimento nao liga nada sozinho.
  const unidadeId=input.unidade_id?String(input.unidade_id).trim().slice(0,100):null;
  let clientWpp:string|null=null;
  clientWpp=input.client_whatsapp?normalizarWhatsapp(input.client_whatsapp):null;
  const proactiveConsent=!isTest&&rating<=3&&input.proactive_consent===true&&Boolean(clientWpp);
  // Anti-review-gating: WhatsApp do cliente é opcional e só serve à recuperação de pendência; nunca condiciona o convite Google.
  let empresaId:string|null=null;let nomeEmpresa:string|undefined;let plan='trial';let slugOrId:string|undefined;let empresaWpp:string|null=null;let googleReviewUrl:string|null=null;
  if(empresaRef){
    const emp=await findEmpresa(empresaRef);if(!emp)throw new ReviewNotFoundError();
    empresaId=emp.id;nomeEmpresa=emp.nome_empresa;plan=String(emp.plan||emp.status||'trial').toLowerCase();slugOrId=emp.slug||emp.id;empresaWpp=normalizarWhatsapp(emp.whatsapp_suporte);googleReviewUrl=writeReviewUrl(emp.google_place_id||parsePlaceId(emp.google_review_url),emp.google_review_url);
    if(!isTest&&!companySelf){
      checkMemoryRate(ip,empresaId!);await checkDbRateByIp(db,empresaId!,ipHash);
      if(comment)await checkDuplicateComment(db,empresaId!,comment);
      await checkOneFeedbackOnly(db,empresaId!,ipHash);
      await checkOneComplaintOnly(db,{empresaId:empresaId!,ipHash,clientWhatsapp:clientWpp,rating});
      const usadas=await contarReviewsMes(empresaId!);const limite=getFeedbackLimit(plan);if(usadas>=limite)throw new ReviewQuotaError(`Limite mensal de avaliações atingido (${limite}). Faça upgrade do plano.`);
    }
  }
  const flags=isTest?['teste_painel']:companySelf?['empresa_auto_feedback']:softFraudFlags({name:name||'Anônimo',comment,rating});
  let aiReply:string|null=null;let aiTags:string|null=null;let aiSkippedQuota=false;
  const planAllowsAi=!isTest&&planTemIA(plan)&&aiConfigured();
  let useAi=planAllowsAi;
  if(useAi&&empresaId&&rating<=3&&comment){const q=await assertEmpresaTokenQuota(empresaId,plan);if(!q.ok){useAi=false;aiSkippedQuota=true;}}
  const useAiSentiment=useAi&&Boolean(comment?.trim());
  const sentiment=await analisarSentimento(rating,comment||'',useAiSentiment,empresaId);
  if(useAi&&rating<=3&&comment){
    try{
      const[resposta,tags]=await Promise.all([gerarRespostaReview(name||'Anônimo',rating,comment,nomeEmpresa,undefined,empresaId,locale),gerarTagsSemanticas(rating,comment,empresaId,locale)]);
      aiReply=limitarRespostaIA(resposta||'',3,180)||null;
      aiTags=tags?.length?JSON.stringify(tags):null;
    }catch(e:any){console.warn('IA review (não bloqueia envio):',e?.message||e);}
  }else if(!isTest&&rating<=3&&comment){aiTags=JSON.stringify(rating<=2?['#NegativeExperience']:['#Neutral']);}
  const baseParams=[empresaId,name||'Anônimo',rating,comment||null,aiReply,aiTags];let result:any;
  const attempts=[
    {sql:`INSERT INTO reviews (empresa_id,name,rating,comment,ai_reply,ai_tags,is_test,ip_hash,fraud_flags,origin,sentiment,sentiment_score,sentiment_source,client_whatsapp,locale,unidade_id,proactive_consent,proactive_consent_at,createdAt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP)`,params:[...baseParams,isTest?1:0,isTest?null:ipHash,flags.length?JSON.stringify(flags):null,isTest?'painel_teste':'publico',sentiment.label,sentiment.score,sentiment.source,clientWpp,locale,unidadeId,proactiveConsent?1:0,proactiveConsent?new Date().toISOString():null]},
    {sql:`INSERT INTO reviews (empresa_id,name,rating,comment,ai_reply,ai_tags,is_test,ip_hash,fraud_flags,origin,client_whatsapp,createdAt) VALUES (?,?,?,?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP)`,params:[...baseParams,isTest?1:0,isTest?null:ipHash,flags.length?JSON.stringify(flags):null,isTest?'painel_teste':'publico',clientWpp]},
    {sql:`INSERT INTO reviews (empresa_id,name,rating,comment,ai_reply,ai_tags,createdAt) VALUES (?,?,?,?,?,?,CURRENT_TIMESTAMP)`,params:baseParams}
  ];
  let lastErr:any;for(const a of attempts){try{result=await db.run(a.sql,a.params);lastErr=null;break;}catch(e){lastErr=e;}}if(lastErr)throw lastErr;
  if(empresaId)invalidateCompanyReviewsCache(empresaId);
  if(!isTest&&empresaId&&rating<=3){
    notifyCrisisReview(db,{empresaId,rating,name:name||undefined,slugOrId}).catch((e)=>console.warn('push crise:',e?.message||e));
    emailDaEmpresa(db,empresaId).then(async(email)=>{if(!email)return;await notificarCriticaPrivada({email,nomeEmpresa:nomeEmpresa||'Empresa',nomeCliente:name||undefined,rating,comment,aiReply,clientWhatsapp:clientWpp,slug:slugOrId,empresaId});try{const ha24h=new Date(Date.now()-24*60*60*1000).toISOString();const row=await db.get(`SELECT COUNT(*) as n FROM reviews WHERE empresa_id=? AND rating<=2 AND COALESCE(is_test,0)=0 AND createdAt>=?`,[empresaId,ha24h]);const n=Number(row?.n||0);if(n>=3)await notificarAlertaCrise({email,nomeEmpresa:nomeEmpresa||'Empresa',quantidade:n,slug:slugOrId,empresaId});}catch{}}).catch((e)=>console.warn('e-mail crítica:',e?.message||e));
  }
  let pendencia_id:string|null=null;if(!isTest&&empresaId&&rating<=3&&clientWpp){try{pendencia_id=(await abrirPendenciaAvaliacao({empresaId,customerPhone:clientWpp,rating,comment,reviewId:result?.lastID},db as any)).pendenciaId;}catch(e:any){console.warn('pendência avaliação:',e?.message||e);}}
  // Dot proativo em 24h: so nota <=3, WhatsApp informado e consentimento
  // explicito gravado; gate desligado por padrao (schedule nao agenda).
  if(proactiveConsent&&empresaId&&clientWpp&&result?.lastID)scheduleProactiveOutreach({reviewId:result.lastID,empresaId,customerPhone:clientWpp,rating,consent:true},db as any).catch((e)=>console.warn('dot proactive:',e?.message||e));
  const outcome=reviewOutcome(rating,googleReviewUrl,isTest?null:empresaWpp,nomeEmpresa);
  return{success:true,id:result?.lastID,...outcome,pendencia_id,ai:Boolean(aiReply),is_test:isTest,sentiment:sentiment.label,ai_skipped_quota:aiSkippedQuota,locale};
}
export async function listarReviews(ref:string,db:Database=getDb()){const emp=await findEmpresa(ref);if(!emp)throw new ReviewNotFoundError();await requireReviewSchema(db);return await db.all(`SELECT * FROM reviews WHERE empresa_id=? ORDER BY id DESC LIMIT 100`,[emp.id]);}
