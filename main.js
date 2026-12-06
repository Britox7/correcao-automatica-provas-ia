/************************************************************
 * 05_Main.gs
 * Orquestração principal, resumo e utilitários gerais
 ************************************************************/

function prepararAutomacao() {
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();

    garantirConfigCompleta(ss);
    garantirGabarito(ss);

    var aba = obterAbaRespostas(ss);
    garantirColunasSaida(aba);

    var headers = getHeaders_(aba);
    var cfg = obterConfiguracoes(ss);
    var col = resolverColunas_(headers, cfg);

    if (col.nomeHeader) setConfigValue(ss, 'COLUNA_NOME', col.nomeHeader);
    if (col.turmaHeader) setConfigValue(ss, 'COLUNA_TURMA', col.turmaHeader);
    if (col.discHeader) setConfigValue(ss, 'COLUNA_DISCURSIVAS', col.discHeader);

    SpreadsheetApp.flush();

    alerta(
      'Preparação concluída!\n\n' +
      'CONFIG: verificada/criada\n' +
      'GABARITO: verificada/criada\n' +
      'Aba de respostas: ' + aba.getName() + '\n' +
      'Colunas de saída: verificadas/criadas\n\n' +
      'Nome: ' + (col.nomeHeader || 'Não detectado') + '\n' +
      'Turma: ' + (col.turmaHeader || 'Não detectada') + '\n' +
      'Discursivas: ' + (col.discHeader || 'Não detectada') +
      '\n\nConfira CONFIG e GABARITO antes de gerar os PDFs.'
    );
  } catch (e) {
    alerta('Erro na preparação:\n' + e.message);
    Logger.log(e.stack);
  }
}


function gerarPDFsAgora() {
  var lock = LockService.getScriptLock();

  if (!lock.tryLock(30000)) {
    alerta('Já existe uma geração em andamento.');
    return;
  }

  try {
    var resultado = executarGeracao_();
    alerta(montarResumo_(resultado));
  } catch (e) {
    alerta('Erro na geração:\n' + e.message);
    Logger.log(e.stack);
  } finally {
    lock.releaseLock();
  }
}


function executarGeracao_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();

  garantirConfigCompleta(ss);
  garantirGabarito(ss);

  var cfg = obterConfiguracoes(ss);
  if (normalizarTexto(cfg.ATIVO) !== 'sim') {
    throw new Error('ATIVO precisa estar definido como SIM na CONFIG.');
  }

  var formId = normalizarFormId_(cfg.FORM_ID);
  var form = FormApp.openById(formId);
  var forcar = normalizarTexto(cfg.FORCAR_GERACAO) === 'sim';

  if (form.isAcceptingResponses() && !forcar) {
    throw new Error(
      'O Forms ainda está aceitando respostas. ' +
      'Feche o formulário ou defina FORCAR_GERACAO=SIM.'
    );
  }

  var respostas = form.getResponses();
  if (!respostas.length) {
    throw new Error('O formulário não possui respostas.');
  }

  var aba = obterAbaRespostas(ss);
  var colSaida = garantirColunasSaida(aba);
  var headers = getHeaders_(aba);
  var col = resolverColunas_(headers, cfg);

  if (!col.nomeCol) throw new Error('Não foi possível identificar a coluna do nome.');
  if (!col.turmaCol) throw new Error('Não foi possível identificar a coluna Turma.');
  if (!col.discCol) throw new Error('Não foi encontrada a coluna NOTA_DISCURSIVAS.');

  var gabarito = carregarGabarito_(ss);
  var itens = indexarItensForm_(form);
  validarGabaritoComForm_(gabarito, itens);

  var maxDisc = 0;
  gabarito.forEach(function(q) {
    if (q.tipo === 'DISCURSIVA') maxDisc += 1;
  });

  var linhas = lerLinhasPlanilha_(aba, col, colSaida);
  var casamento = casarRespostas_(respostas, linhas);

  var registros = [];
  var pendentesIA = [];

  // 1ª etapa: corrige objetivas e reaproveita quem já está com STATUS_CORRECAO = OK
  casamento.pares.forEach(function(par) {
    try {
      if (par.linha.statusSalvo === 'OK' && par.linha.notaFinalSalva !== '') {
        registros.push({
          rowIndex: par.linha.rowIndex,
          nome: par.linha.nomeSheet,
          turma: par.linha.turmaSheet,
          timestampMs: par.resp.getTimestamp().getTime(),
          notaObjetiva: Number(par.linha.notaObjSalva) || 0,
          notaDiscursiva: Number(par.linha.notaDiscSalva) || 0,
          notaFinal: Number(par.linha.notaFinalSalva),
          statusCorrecao: 'OK',
          statusPdf: '',
          pdfUrl: '',
          erro: '',
          avisos: [],
          duplicado: false,
          bloqueiaTurma: false
        });
        return;
      }

      var reg = prepararRegistroObjetiva_(par.resp, par.linha, gabarito, maxDisc, cfg);
      registros.push(reg);

      if (maxDisc > 0 && reg.statusCorrecao === 'PENDENTE_IA') {
        pendentesIA.push(reg);
      }
    } catch (e) {
      registros.push(registroErro_(par, e));
    }
  });

  // 2ª etapa: envia as discursivas em lotes para a IA
  if (pendentesIA.length > 0) {
    corrigirDiscursivasEmLotes_(pendentesIA, gabarito, maxDisc, TAMANHO_LOTE_IA);
  }

  var dedup = deduplicar_(registros);
  var grupos = agruparTurmas_(dedup.mantidos);
  var raiz = obterPastaRaiz_(cfg);
  var pdfs = gerarPdfsPorTurma_(grupos, raiz, cfg);

  registros.forEach(function(r) {
    if (r.rowIndex) {
      gravarResultado_(aba, r.rowIndex, colSaida, r);
    }
  });

  SpreadsheetApp.flush();

  return {
    respostasForm: respostas.length,
    linhasPlanilha: linhas.length,
    casadas: casamento.pares.length,
    semLinha: casamento.semLinha.length,
    semResposta: casamento.semResposta.length,
    duplicados: dedup.duplicados.length,
    pendentes: dedup.mantidos.filter(function(r) {
      return r.statusCorrecao === 'PENDENTE_DISCURSIVA';
    }).length,
    errosAlunos: dedup.mantidos.filter(function(r) {
      return r.statusCorrecao === 'ERRO';
    }).length,
    turmas: grupos.length,
    pdfsGerados: pdfs.gerados,
    turmasBloqueadas: pdfs.bloqueadas,
    turmasComErro: pdfs.comErro,
    paiUrl: raiz.getUrl()
  };
}


function registroErro_(par, erro) {
  return {
    rowIndex: par.linha.rowIndex,
    nome: par.linha.nomeSheet,
    turma: par.linha.turmaSheet,
    timestampMs: par.resp.getTimestamp().getTime(),
    notaObjetiva: '',
    notaDiscursiva: '',
    notaFinal: '',
    statusCorrecao: 'ERRO',
    statusPdf: 'ERRO',
    pdfUrl: '',
    erro: erro.message || String(erro),
    avisos: [],
    duplicado: false,
    bloqueiaTurma: true
  };
}


function montarResumo_(r) {
  var msg = 'Processamento concluído!\n\n';
  msg += 'Respostas no Forms: ' + r.respostasForm + '\n';
  msg += 'Linhas na planilha: ' + r.linhasPlanilha + '\n';
  msg += 'Respostas associadas: ' + r.casadas + '\n';
  msg += 'PDFs gerados: ' + r.pdfsGerados + '\n';
  msg += 'Turmas: ' + r.turmas + '\n';

  if (r.duplicados) msg += 'Duplicados ignorados: ' + r.duplicados + '\n';
  if (r.pendentes) msg += 'Pendências: ' + r.pendentes + '\n';
  if (r.errosAlunos) msg += 'Alunos com erro: ' + r.errosAlunos + '\n';
  if (r.turmasBloqueadas) msg += 'Turmas bloqueadas: ' + r.turmasBloqueadas + '\n';
  if (r.turmasComErro) msg += 'Turmas com erro: ' + r.turmasComErro + '\n';

  msg += '\nPasta do Drive:\n' + r.paiUrl;
  return msg;
}


/************************************************************
 * UTILITÁRIOS GERAIS
 ************************************************************/

function normalizarFormId_(valor) {
  var v = String(valor || '').trim();
  if (!v) throw new Error('FORM_ID não preenchido na CONFIG.');

  var m = v.match(/\/d\/([a-zA-Z0-9_-]+)/);
  if (m) return m[1];
  if (/^[a-zA-Z0-9_-]{20,}$/.test(v)) return v;

  throw new Error('FORM_ID inválido.');
}


function normalizarTipo_(valor) {
  var t = normalizarTexto(valor).replace(/[^a-z]/g, '');
  if (t === 'multipla' || t === 'multiplaescolha') return 'MULTIPLA';
  if (t === 'certoerrado' || t === 'verdadeirofalso' || t === 'vf') return 'CERTOERRADO';
  if (t === 'grade' || t === 'matriz') return 'GRADE';
  if (t === 'discursiva' || t === 'paragrafo' || t === 'textolongo') return 'DISCURSIVA';
  return '';
}


function normalizarTexto(valor) {
  return String(valor == null ? '' : valor)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}


function paraNumero_(valor) {
  if (typeof valor === 'number') return valor;
  var s = String(valor || '').trim().replace(',', '.');
  if (!s) return NaN;
  var n = Number(s);
  return isNaN(n) ? NaN : n;
}


function arredondar2_(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}


function formatarNota_(v) {
  if (v === '' || v == null || isNaN(Number(v))) return '—';
  var nota = Math.min(10, Number(v));
  return nota.toFixed(2).replace('.', ',');
}


function escaparHtml_(v) {
  return String(v == null ? '' : v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}


function sanitizarNome_(v) {
  var s = String(v || '')
    .trim()
    .replace(/[\\\/:*?"<>|]/g, '-')
    .replace(/\s+/g, ' ');
  return (s || 'Turma').substring(0, 100);
}


function alerta(mensagem) {
  try {
    SpreadsheetApp.getUi().alert(mensagem);
  } catch (e) {
    Logger.log(mensagem);
  }
}