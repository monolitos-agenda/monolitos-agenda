import { http } from '@google-cloud/functions-framework';
import admin from 'firebase-admin';

admin.initializeApp();

// Fortaleza/Brasília = UTC-3, sem horário de verão
const OFFSET_MS = 3 * 60 * 60 * 1000;
// Tolerância: se a função atrasar um pouco (fila do Scheduler, cold start etc.),
// ainda dispara se o alvo já passou há até 3 minutos.
const JANELA_MS = 3 * 60 * 1000;
// Mantém só os últimos N ids já notificados (evita o documento crescer para sempre)
const MAX_HISTORICO = 500;

function textoLembrete(min) {
  if (min === '1440') return '1 dia antes';
  if (min === '60') return '1 hora antes';
  return `${min} min antes`;
}

http('verificarLembretes', async (req, res) => {
  try {
    const db = admin.firestore();
    const docRef = db.collection('agenda').doc('dados-monolitos');
    const enviadosRef = db.collection('agenda').doc('lembretes-enviados');

    const [snap, enviadosSnap] = await Promise.all([docRef.get(), enviadosRef.get()]);
    if (!snap.exists) { res.status(200).send('Sem dados no Firestore.'); return; }

    const data = snap.data();
    const compromissos = data.compromissos || [];
    const tokens = (data.fcmTokens || []).map(t => t.token).filter(Boolean);
    if (!tokens.length) { res.status(200).send('Nenhum dispositivo com notificações ativadas.'); return; }

    const jaEnviados = (enviadosSnap.exists ? enviadosSnap.data().ids : []) || [];
    const jaEnviadosSet = new Set(jaEnviados);

    // "agora" no fuso de Fortaleza (UTC-3)
    const agoraFortaleza = new Date(Date.now() - OFFSET_MS);

    const pendentes = compromissos.filter(c => {
      if (c.concluido) return false;
      if (!c.lembrete || c.lembrete === '0') return false;
      if (jaEnviadosSet.has(c.id)) return false;
      if (!c.data || !c.hora) return false;
      const dataHora = new Date(`${c.data}T${c.hora}:00`);
      const alvo = new Date(dataHora.getTime() - parseInt(c.lembrete, 10) * 60000);
      const diffMs = agoraFortaleza.getTime() - alvo.getTime();
      return diffMs >= 0 && diffMs < JANELA_MS;
    });

    if (!pendentes.length) { res.status(200).send('Nenhum lembrete pendente.'); return; }

    const novosEnviados = [];
    let ultimoResp = null;

    for (const c of pendentes) {
      const message = {
        notification: {
          title: `🔔 ${c.titulo}`,
          body: `${c.hora}${c.cliente ? ' — ' + c.cliente : ''} (lembrete: ${textoLembrete(c.lembrete)})`
        },
        tokens
      };
      ultimoResp = await admin.messaging().sendEachForMulticast(message);
      novosEnviados.push(c.id);

      const tokensInvalidos = [];
      ultimoResp.responses.forEach((r, i) => {
        if (!r.success && r.error?.code === 'messaging/registration-token-not-registered') {
          tokensInvalidos.push(tokens[i]);
        }
      });
      if (tokensInvalidos.length) {
        const fcmTokensLimpos = (data.fcmTokens || []).filter(t => !tokensInvalidos.includes(t.token));
        await docRef.update({ fcmTokens: fcmTokensLimpos });
      }
    }

    const todosEnviados = [...jaEnviados, ...novosEnviados].slice(-MAX_HISTORICO);
    await enviadosRef.set({ ids: todosEnviados, atualizadoEm: new Date().toISOString() });

    res.status(200).send(`OK — ${novosEnviados.length} lembrete(s) enviado(s).`);
  } catch (e) {
    console.error(e);
    res.status(500).send('Erro: ' + e.message);
  }
});
