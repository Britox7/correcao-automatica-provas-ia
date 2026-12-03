/************************************************************
- SISTEMA AUTOMÁTICO DE AVALIAÇÃO
- Google Forms + Google Sheets + Gemini AI + Google Drive
 *
- Funcionalidades:
- - Preparação automática da planilha
- - Criação/verificação de CONFIG e GABARITO
- - Correção de questões objetivas
- - Correção de questões discursivas via Gemini em lotes (10 alunos/chamada)
- - Reaproveitamento de alunos já corrigidos (STATUS_CORRECAO = OK)
- - Discursivas valendo 1 ponto cada
- - Discursivas: 0, 0.5 ou 1 ponto
- - Nota final limitada a 10 pontos
- - Geração de PDFs separados por turma
- - Registro de erros e status
 ************************************************************/

var CONFIG_SHEET = 'CONFIG';
var GABARITO_SHEET = 'GABARITO';

var GEMINI_MODEL = 'gemini-3.5-flash-lite';
var TAMANHO_LOTE_IA = 10;

var OUTPUT_HEADERS = [
  'NOTA_OBJETIVA',
  'NOTA_DISCURSIVAS',
  'NOTA_FINAL',
  'STATUS_CORRECAO',
  'STATUS_PDF',
  'PDF_URL',
  'ERRO_LOG'
];

var CONFIG_DEFAULTS = {
  ATIVO: 'SIM',
  FORM_ID: '',
  PASTA_RAIZ_ID: '',
  NOME_PROVA: 'Avaliação',
  COLUNA_NOME: '',
  COLUNA_TURMA: 'Turma',
  COLUNA_DISCURSIVAS: 'NOTA_DISCURSIVAS',
  FORCAR_GERACAO: 'NAO'
};


/************************************************************
- MENU
 ************************************************************/

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('Avaliação')
    .addItem('1) Preparar automação', 'prepararAutomacao')
    .addItem('2) Gerar PDFs agora', 'gerarPDFsAgora')
    .addSeparator()
    .addItem('Ver configurações', 'verConfiguracoes')
    .addToUi();
}


/************************************************************
- PREPARAÇÃO AUTOMÁTICA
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

    if (col.nomeHeader) {
      setConfigValue(ss, 'COLUNA_NOME', col.nomeHeader);
    }

    if (col.turmaHeader) {
      setConfigValue(ss, 'COLUNA_TURMA', col.turmaHeader);
    }

    if (col.discHeader) {
      setConfigValue(ss, 'COLUNA_DISCURSIVAS', col.discHeader);
    }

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


/************************************************************
- GERAR PDFs
 ************************************************************/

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

  if (!col.nomeCol) {
    throw new Error('Não foi possível identificar a coluna do nome.');
  }

  if (!col.turmaCol) {
    throw new Error('Não foi possível identificar a coluna Turma.');
  }

  if (!col.discCol) {
    throw new Error('Não foi encontrada a coluna NOTA_DISCURSIVAS.');
  }

  var gabarito = carregarGabarito_(ss);
  var itens = indexarItensForm_(form);

  validarGabaritoComForm_(gabarito, itens);

  /**************************************************
- LIMITE MÁXIMO DAS DISCURSIVAS
   *
- Cada discursiva vale exatamente 1 ponto.
   **************************************************/

  var maxDisc = 0;

  gabarito.forEach(function(q) {
    if (q.tipo === 'DISCURSIVA') {
      maxDisc += 1;
    }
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

      var reg = prepararRegistroObjetiva_(
        par.resp,
        par.linha,
        gabarito,
        maxDisc,
        cfg
      );

      registros.push(reg);

      if (maxDisc > 0 && reg.statusCorrecao === 'PENDENTE_IA') {
        pendentesIA.push(reg);
      }

    } catch (e) {
      registros.push(registroErro_(par, e));
    }
  });

  // 2ª etapa: envia as discursivas em lotes de 10 alunos por chamada
  if (pendentesIA.length > 0) {
    corrigirDiscursivasEmLotes_(pendentesIA, gabarito, maxDisc, TAMANHO_LOTE_IA);
  }

  var dedup = deduplicar_(registros);
  var grupos = agruparTurmas_(dedup.mantidos);

  var raiz = obterPastaRaiz_(cfg);

  var pdfs = gerarPdfsPorTurma_(
    grupos,
    raiz,
    cfg
  );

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


/************************************************************
- CONFIG
 ************************************************************/

function garantirConfigCompleta(ss) {
  var sheet = ss.getSheetByName(CONFIG_SHEET);

  if (!sheet) {
    sheet = ss.insertSheet(CONFIG_SHEET);
  }

  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, 2)
      .setValues([['CHAVE', 'VALOR']]);
  }

  var valores = sheet.getRange(
    1, 1,
    Math.max(sheet.getLastRow(), 1),
    2
  ).getValues();

  var existentes = {};

  for (var i = 1; i < valores.length; i++) {
    var chave = String(valores[i][0]).trim().toUpperCase();

    if (chave) existentes[chave] = true;
  }

  Object.keys(CONFIG_DEFAULTS).forEach(function(chave) {
    if (!existentes[chave]) {
      sheet.appendRow([chave, CONFIG_DEFAULTS[chave]]);
    }
  });

  sheet.getRange(1, 1, 1, 2).setFontWeight('bold');
  sheet.setFrozenRows(1);

  return sheet;
}


function obterConfiguracoes(ss) {
  var sheet = garantirConfigCompleta(ss);

  var valores = sheet.getRange(
    1, 1,
    sheet.getLastRow(),
    2
  ).getValues();

  var cfg = {};

  for (var i = 1; i < valores.length; i++) {
    var chave = String(valores[i][0]).trim().toUpperCase();

    if (!chave) continue;

    cfg[chave] = String(
      valores[i][1] == null ? '' : valores[i][1]
    ).trim();
  }

  Object.keys(CONFIG_DEFAULTS).forEach(function(chave) {
    if (cfg[chave] === undefined) {
      cfg[chave] = CONFIG_DEFAULTS[chave];
    }
  });

  cfg.ATIVO = cfg.ATIVO.toUpperCase();
  cfg.FORCAR_GERACAO = cfg.FORCAR_GERACAO.toUpperCase();

  return cfg;
}


function setConfigValue(ss, chave, valor) {
  var sheet = garantirConfigCompleta(ss);

  var valores = sheet.getRange(
    1, 1,
    sheet.getLastRow(),
    2
  ).getValues();

  var alvo = String(chave).trim().toUpperCase();

  for (var i = 1; i < valores.length; i++) {
    if (
      String(valores[i][0]).trim().toUpperCase() === alvo
    ) {
      sheet.getRange(i + 1, 2).setValue(valor);
      return;
    }
  }

  sheet.appendRow([alvo, valor]);
}


function verConfiguracoes() {
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var cfg = obterConfiguracoes(ss);

    var msg = 'CONFIGURAÇÕES\n\n';

    Object.keys(cfg).forEach(function(k) {
      msg += k + ': ' + (cfg[k] || '(vazio)') + '\n';
    });

    msg += '\nModelo Gemini: ' + GEMINI_MODEL;

    alerta(msg);

  } catch (e) {
    alerta(e.message);
  }
}


/************************************************************
- GABARITO
 *
- Colunas:
- PERGUNTA_TITULO | TIPO | RESPOSTA_CERTA | PONTOS
 *
- Tipos:
- MULTIPLA
- CERTOERRADO
- GRADE
- DISCURSIVA
 *
- Discursivas:
- - Valem obrigatoriamente 1 ponto.
- - Não dependem do valor informado na coluna PONTOS.
 ************************************************************/

function garantirGabarito(ss) {
  var sheet = ss.getSheetByName(GABARITO_SHEET);

  if (!sheet) {
    sheet = ss.insertSheet(GABARITO_SHEET);
  }

  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, 4).setValues([[
      'PERGUNTA_TITULO',
      'TIPO',
      'RESPOSTA_CERTA',
      'PONTOS'
    ]]);
  }

  sheet.getRange(1, 1, 1, 4).setFontWeight('bold');
  sheet.setFrozenRows(1);

  return sheet;
}


function carregarGabarito_(ss) {
  var sheet = garantirGabarito(ss);

  if (sheet.getLastRow() < 2) {
    throw new Error('Preencha a aba GABARITO.');
  }

  var dados = sheet.getRange(
    2, 1,
    sheet.getLastRow() - 1,
    4
  ).getValues();

  var resultado = [];
  var vistos = {};

  dados.forEach(function(linha, i) {
    var titulo = String(linha[0] || '').trim();

    if (!titulo) return;

    var tipo = normalizarTipo_(linha[1]);
    var resposta = String(linha[2] || '').trim();
    var pontos = paraNumero_(linha[3]);

    if (!tipo) {
      throw new Error(
        'Tipo inválido na linha ' + (i + 2) + ' do GABARITO.'
      );
    }

    /**************************************************
- DISCURSIVAS:
- Pontuação obrigatoriamente fixada em 1.
     **************************************************/

    if (tipo === 'DISCURSIVA') {
      pontos = 1;

    } else {
      if (isNaN(pontos) || pontos <= 0) {
        throw new Error(
          'Pontos inválidos na linha ' + (i + 2) + ' do GABARITO.'
        );
      }
    }

    if (
      (tipo === 'MULTIPLA' || tipo === 'CERTOERRADO') &&
      !resposta
    ) {
      throw new Error(
        'Informe a resposta correta na linha ' + (i + 2)
      );
    }

    var norm = normalizarTexto(titulo);

    if (vistos[norm]) {
      throw new Error('Título duplicado no GABARITO: ' + titulo);
    }

    vistos[norm] = true;

    var obj = {
      titulo: titulo,
      tituloNorm: norm,
      tipo: tipo,
      resposta: resposta,
      pontos: pontos
    };

    if (tipo === 'GRADE') {
      try {
        obj.gradeMap = JSON.parse(resposta);
      } catch (e) {
        throw new Error(
          'A resposta de GRADE precisa ser um JSON válido: ' + titulo
        );
      }
    }

    resultado.push(obj);
  });

  if (!resultado.length) {
    throw new Error('Nenhuma questão encontrada no GABARITO.');
  }

  return resultado;
}


/************************************************************
- IDENTIFICAÇÃO DA ABA DE RESPOSTAS
 ************************************************************/

function obterAbaRespostas(ss) {
  var sheets = ss.getSheets();

  for (var i = 0; i < sheets.length; i++) {
    var sh = sheets[i];

    if (
      sh.getName() === CONFIG_SHEET ||
      sh.getName() === GABARITO_SHEET
    ) {
      continue;
    }

    var headers = getHeaders_(sh);

    var temTimestamp = headers.some(function(h) {
      var n = normalizarTexto(h);

      return (
        n.indexOf('carimbo') >= 0 ||
        n.indexOf('timestamp') >= 0 ||
        n.indexOf('datahora') >= 0 ||
        n.indexOf('data/hora') >= 0
      );
    });

    if (temTimestamp) return sh;
  }

  for (var j = 0; j < sheets.length; j++) {
    var nome = normalizarTexto(sheets[j].getName());

    if (
      nome.indexOf('resposta') >= 0 ||
      nome.indexOf('formulario') >= 0
    ) {
      if (
        sheets[j].getName() !== CONFIG_SHEET &&
        sheets[j].getName() !== GABARITO_SHEET
      ) {
        return sheets[j];
      }
    }
  }

  throw new Error('Não foi encontrada a aba de respostas do Forms.');
}


function getHeaders_(sheet) {
  return sheet.getRange(
    1, 1,
    1,
    Math.max(sheet.getLastColumn(), 1)
  ).getValues()[0];
}


function garantirColunasSaida(sheet) {
  var headers = getHeaders_(sheet);
  var next = sheet.getLastColumn();
  var map = {};

  OUTPUT_HEADERS.forEach(function(h) {
    var col = obterColunaPorNome_(headers, h);

    if (!col) {
      next++;
      sheet.getRange(1, next)
        .setValue(h)
        .setFontWeight('bold');

      headers[next - 1] = h;
      col = next;
    }

    map[h] = col;
  });

  SpreadsheetApp.flush();

  return map;
}


/************************************************************
- DETECTAR COLUNAS
 ************************************************************/

function resolverColunas_(headers, cfg) {
  var ts = encontrarColunaPorTermos_(
    headers,
    ['carimbo', 'timestamp', 'data/hora', 'datahora'],
    []
  ) || 1;

  var nome = obterColunaPorNome_(headers, cfg.COLUNA_NOME);

  if (!nome) {
    nome = encontrarColunaPorTermos_(
      headers,
      ['nome completo', 'nome do aluno', 'aluno', 'nome'],
      ['nota', 'status', 'pdf', 'erro', 'turma']
    );
  }

  var turma = obterColunaPorNome_(headers, cfg.COLUNA_TURMA);

  if (!turma) {
    turma = encontrarColunaPorTermos_(
      headers,
      ['turma'],
      ['nota', 'status', 'pdf', 'erro']
    );
  }

  var disc = obterColunaPorNome_(
    headers,
    cfg.COLUNA_DISCURSIVAS
  );

  if (!disc) {
    disc = encontrarColunaPorTermos_(
      headers,
      ['nota discursiva'],
      ['status', 'pdf', 'erro']
    );
  }

  return {
    timestampCol: ts,
    nomeCol: nome,
    turmaCol: turma,
    discCol: disc,

    timestampHeader: headers[ts - 1] || '',
    nomeHeader: headers[nome - 1] || '',
    turmaHeader: headers[turma - 1] || '',
    discHeader: headers[disc - 1] || ''
  };
}


function obterColunaPorNome_(headers, nome) {
  var alvo = normalizarTexto(nome);

  if (!alvo) return 0;

  for (var i = 0; i < headers.length; i++) {
    if (normalizarTexto(headers[i]) === alvo) {
      return i + 1;
    }
  }

  return 0;
}


function encontrarColunaPorTermos_(headers, termos, excluir) {
  for (var i = 0; i < headers.length; i++) {
    var h = normalizarTexto(headers[i]);

    if (!h) continue;

    var bloqueado = excluir.some(function(e) {
      return h.indexOf(normalizarTexto(e)) >= 0;
    });

    if (bloqueado) continue;

    var encontrou = termos.some(function(t) {
      return h.indexOf(normalizarTexto(t)) >= 0;
    });

    if (encontrou) return i + 1;
  }

  return 0;
}


/************************************************************
- LER LINHAS DA PLANILHA
 ************************************************************/

function lerLinhasPlanilha_(sheet, col, colSaida) {
  if (sheet.getLastRow() < 2) return [];

  var dados = sheet.getRange(
    2, 1,
    sheet.getLastRow() - 1,
    sheet.getLastColumn()
  ).getValues();

  var linhas = [];

  dados.forEach(function(row, i) {
    var ts = row[col.timestampCol - 1];

    var nome = String(
      row[col.nomeCol - 1] || ''
    ).trim();

    var turma = String(
      row[col.turmaCol - 1] || ''
    ).trim();

    var temAlgo = row.some(function(v) {
      return v !== '' && v !== null;
    });

    if (!temAlgo) return;

    linhas.push({
      rowIndex: i + 2,
      values: row,
      timestamp: ts,
      nomeSheet: nome,
      turmaSheet: turma,
      notaObjSalva: colSaida.NOTA_OBJETIVA ? row[colSaida.NOTA_OBJETIVA - 1] : '',
      notaDiscSalva: colSaida.NOTA_DISCURSIVAS ? row[colSaida.NOTA_DISCURSIVAS - 1] : '',
      notaFinalSalva: colSaida.NOTA_FINAL ? row[colSaida.NOTA_FINAL - 1] : '',
      statusSalvo: colSaida.STATUS_CORRECAO ? String(row[colSaida.STATUS_CORRECAO - 1] || '').trim() : ''
    });
  });

  return linhas;
}


/************************************************************
- ASSOCIAR RESPOSTAS DO FORMS ÀS LINHAS DA SHEETS
 ************************************************************/

function casarRespostas_(respostas, linhas) {
  var pares = [];
  var semLinha = [];
  var semResposta = [];

  var usadas = {};

  respostas.forEach(function(resp) {
    var ts = resp.getTimestamp().getTime();

    var melhor = null;
    var menorDist = Infinity;

    linhas.forEach(function(l) {
      if (usadas[l.rowIndex]) return;

      if (!(l.timestamp instanceof Date)) return;

      var diff = Math.abs(
        l.timestamp.getTime() - ts
      );

      if (diff < menorDist) {
        menorDist = diff;
        melhor = l;
      }
    });

    if (melhor && menorDist <= 120000) {
      usadas[melhor.rowIndex] = true;

      pares.push({
        resp: resp,
        linha: melhor
      });

    } else {
      semLinha.push(resp);
    }
  });

  linhas.forEach(function(l) {
    if (!usadas[l.rowIndex]) {
      semResposta.push(l);
    }
  });

  return {
    pares: pares,
    semLinha: semLinha,
    semResposta: semResposta
  };
}


/************************************************************
- INDEXAR E VALIDAR QUESTÕES DO FORMS
 ************************************************************/

function indexarItensForm_(form) {
  return form.getItems().map(function(item) {
    return {
      item: item,
      id: item.getId(),
      titulo: item.getTitle(),
      norm: normalizarTexto(item.getTitle()),
      tipo: item.getType()
    };
  });
}


function validarGabaritoComForm_(gabarito, itens) {
  gabarito.forEach(function(q) {
    var encontrados = itens.filter(function(it) {
      return it.norm === q.tituloNorm;
    });

    if (!encontrados.length) {
      throw new Error(
        'Pergunta não encontrada no Forms: ' + q.titulo
      );
    }

    if (encontrados.length > 1) {
      throw new Error(
        'Pergunta ambígua no Forms: ' + q.titulo
      );
    }

    q.item = encontrados[0].item;
    q.itemId = encontrados[0].id;
    q.itemTipo = encontrados[0].tipo;

    if (q.tipo === 'DISCURSIVA') {
      if (
        q.itemTipo !== FormApp.ItemType.TEXT &&
        q.itemTipo !== FormApp.ItemType.PARAGRAPH_TEXT
      ) {
        throw new Error(
          'A questão discursiva não é de texto: ' + q.titulo
        );
      }
    }

    if (q.tipo === 'GRADE') {
      if (q.itemTipo !== FormApp.ItemType.GRID) {
        throw new Error(
          'Questão GRADE não corresponde a uma grade do Forms: ' +
          q.titulo
        );
      }
    }

    if (
      q.tipo === 'MULTIPLA' ||
      q.tipo === 'CERTOERRADO'
    ) {
      if (
        q.itemTipo !== FormApp.ItemType.MULTIPLE_CHOICE &&
        q.itemTipo !== FormApp.ItemType.LIST
      ) {
        throw new Error(
          'Questão objetiva incompatível: ' + q.titulo
        );
      }
    }
  });
}


/************************************************************
- CORREÇÃO DAS OBJETIVAS E PREPARO DO REGISTRO
 ************************************************************/

function prepararRegistroObjetiva_(
  resp,
  linha,
  gabarito,
  maxDisc,
  cfg
) {
  var itemResponses = resp.getItemResponses();
  var porId = {};

  itemResponses.forEach(function(ir) {
    porId[ir.getItem().getId()] = ir;
  });

  var nome = linha.nomeSheet;
  var turma = linha.turmaSheet;

  if (!nome) {
    nome = buscarRespostaPorTitulo_(resp, cfg.COLUNA_NOME);
  }

  if (!turma) {
    turma = buscarRespostaPorTitulo_(resp, cfg.COLUNA_TURMA);
  }

  nome = String(nome || '').replace(/\s+/g, ' ').trim();
  turma = String(turma || '').replace(/\s+/g, ' ').trim();

  var notaObjetiva = 0;

  gabarito.forEach(function(q) {
    if (q.tipo === 'DISCURSIVA') return;

    var ir = porId[q.itemId];

    if (!ir) return;

    var resposta = ir.getResponse();

    if (
      q.tipo === 'MULTIPLA' ||
      q.tipo === 'CERTOERRADO'
    ) {
      var aceitos = q.resposta.split('|').map(function(v) {
        return normalizarTexto(v);
      });

      var atual = Array.isArray(resposta)
        ? resposta.join(' | ')
        : String(resposta || '');

      if (aceitos.indexOf(normalizarTexto(atual)) >= 0) {
        notaObjetiva += q.pontos;
      }
    }

    if (q.tipo === 'GRADE') {
      var rows = q.item.asGridItem().getRows();
      var arr = Array.isArray(resposta) ? resposta : [];

      var acertos = 0;

      rows.forEach(function(label, i) {
        var esperado = q.gradeMap[label];
        var obtido = arr[i];

        if (
          obtido &&
          normalizarTexto(obtido) ===
          normalizarTexto(esperado)
        ) {
          acertos++;
        }
      });

      if (rows.length) {
        notaObjetiva +=
          q.pontos * acertos / rows.length;
      }
    }
  });

  // Limite de segurança da nota objetiva.
  notaObjetiva = Math.min(
    10,
    arredondar2_(notaObjetiva)
  );

  var temDiscursiva = maxDisc > 0;

  return {
    rowIndex: linha.rowIndex,
    nome: nome,
    turma: turma,
    timestampMs: resp.getTimestamp().getTime(),
    porId: porId,

    notaObjetiva: notaObjetiva,
    notaDiscursiva: 0,
    notaFinal: temDiscursiva ? '' : notaObjetiva,

    statusCorrecao: temDiscursiva ? 'PENDENTE_IA' : 'OK',
    statusPdf: '',
    pdfUrl: '',
    erro: '',
    avisos: [],
    duplicado: false,

    bloqueiaTurma: temDiscursiva
  };
}


/************************************************************
- GEMINI — CORREÇÃO DAS DISCURSIVAS EM LOTES
 *
- Envia vários alunos em uma única chamada de API.
- Cada discursiva:
- 1 ponto = correta
- 0.5 ponto = parcialmente correta
- 0 ponto = incorreta
 ************************************************************/

function corrigirDiscursivasEmLotes_(pendentes, gabarito, maxDisc, tamanhoLote) {
  var apiKey = PropertiesService
    .getScriptProperties()
    .getProperty('GEMINI_API_KEY');

  if (!apiKey) {
    throw new Error(
      'GEMINI_API_KEY não configurada nas propriedades do script.'
    );
  }

  var questoesDisc = gabarito.filter(function(q) {
    return q.tipo === 'DISCURSIVA';
  });

  if (!questoesDisc.length) return;

  var enunciados = questoesDisc.map(function(q, idx) {
    return {
      questaoId: idx + 1,
      titulo: q.titulo,
      gabarito: q.resposta,
      pontosMaximos: 1
    };
  });

  for (var i = 0; i < pendentes.length; i += tamanhoLote) {
    if (i > 0) {
      Utilities.sleep(2000);
    }

    var lote = pendentes.slice(i, i + tamanhoLote);

    var alunosPayload = lote.map(function(reg) {
      return {
        alunoId: reg.rowIndex,
        respostas: questoesDisc.map(function(q, idx) {
          var ir = reg.porId[q.itemId];
          return {
            questaoId: idx + 1,
            respostaAluno: ir
              ? String(ir.getResponse() || '').trim()
              : ''
          };
        })
      };
    });

    var prompt = `
Você é um professor avaliador experiente.

Corrija as questões discursivas de vários alunos.

REGRA OBRIGATÓRIA DE PONTUAÇÃO:

Cada questão discursiva vale EXATAMENTE 1 ponto máximo.

Você só pode atribuir uma destas três notas:

- 1.0 = resposta completamente correta.
- 0.5 = resposta parcialmente correta.
- 0.0 = resposta incorreta, vazia ou sem relação com a pergunta.

É PROIBIDO atribuir notas como:
0.2, 0.3, 0.7, 1.2, 1.5, 2.0 ou qualquer outro valor.

CRITÉRIOS:

- Avalie o conteúdo e o significado.
- Não exija palavras exatamente iguais ao gabarito.
- Aceite sinônimos e explicações equivalentes.
- Atribua 1.0 somente quando a resposta estiver correta.
- Atribua 0.5 quando houver compreensão parcial relevante.
- Atribua 0.0 quando estiver incorreta, vazia ou sem relação com a pergunta.
- Não ultrapasse 1.0 ponto por questão.
- Não invente informações que não estejam na resposta.
- Seja consistente e justo.
- Não desconte por erros gramaticais, exceto quando impedirem compreensão.
- Avalie somente o que cada aluno respondeu, identificando-o rigorosamente pelo "alunoId".

Retorne SOMENTE JSON válido neste formato exato:

{
  "resultados": [
    {
      "alunoId": 2,
      "correcoes": [
        {
          "questaoId": 1,
          "nota": 1.0,
          "justificativa": "Resposta correta."
        },
        {
          "questaoId": 2,
          "nota": 0.5,
          "justificativa": "Resposta parcialmente correta."
        }
      ]
    }
  ]
}

QUESTÕES E GABARITOS:
${JSON.stringify(enunciados, null, 2)}

RESPOSTAS DOS ALUNOS:
${JSON.stringify(alunosPayload, null, 2)}
`;

    var url =
      'https://generativelanguage.googleapis.com/v1beta/models/' +
      GEMINI_MODEL +
      ':generateContent';

    var payload = {
      contents: [{
        role: 'user',
        parts: [{
          text: prompt
        }]
      }],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: 'application/json'
      }
    };

    try {
      var response = UrlFetchApp.fetch(url, {
        method: 'post',
        contentType: 'application/json',
        headers: {
          'x-goog-api-key': apiKey
        },
        payload: JSON.stringify(payload),
        muteHttpExceptions: true
      });

      var http = response.getResponseCode();
      var textoResposta = response.getContentText();

      if (http < 200 || http >= 300) {
        throw new Error(
          'Gemini retornou HTTP ' + http + ': ' +
          textoResposta.substring(0, 400)
        );
      }

      var dados = JSON.parse(textoResposta);

      if (
        !dados.candidates ||
        !dados.candidates.length ||
        !dados.candidates[0].content
      ) {
        throw new Error('Resposta vazia do Gemini.');
      }

      var texto = dados.candidates[0].content.parts
        .map(function(p) {
          return p.text || '';
        })
        .join('');

      var parsed;

      try {
        parsed = JSON.parse(texto);
      } catch (e) {
        throw new Error('O Gemini retornou JSON inválido.');
      }

      if (!parsed.resultados || !Array.isArray(parsed.resultados)) {
        throw new Error('Formato de lote inválido retornado pelo Gemini.');
      }

      lote.forEach(function(reg) {
        try {
          var resAluno = parsed.resultados.find(function(r) {
            return Number(r.alunoId) === reg.rowIndex;
          });

          if (!resAluno || !Array.isArray(resAluno.correcoes)) {
            throw new Error('Aluno ausente no retorno da IA.');
          }

          var total = 0;

          questoesDisc.forEach(function(q, idx) {
            var qId = idx + 1;
            var corr = resAluno.correcoes.find(function(c) {
              return Number(c.questaoId) === qId;
            });

            if (!corr) {
              throw new Error(
                'Correção ausente para a questão ' + qId
              );
            }

            var nota = Number(corr.nota);

            if (isNaN(nota)) {
              throw new Error(
                'Nota inválida para a questão ' + qId
              );
            }

            // Normalização obrigatória: 0 | 0.5 | 1
            nota = Math.max(0, Math.min(1, nota));

            if (nota >= 0.75) {
              nota = 1;
            } else if (nota >= 0.25) {
              nota = 0.5;
            } else {
              nota = 0;
            }

            total += nota;
          });

          reg.notaDiscursiva = Math.min(maxDisc, arredondar2_(total));
          reg.notaFinal = arredondar2_(
            Math.min(10, reg.notaObjetiva + reg.notaDiscursiva)
          );
          reg.statusCorrecao = 'OK';
          reg.bloqueiaTurma = false;

        } catch (errAluno) {
          reg.statusCorrecao = 'ERRO';
          reg.erro = 'Erro na correção por IA: ' + errAluno.message;
          reg.bloqueiaTurma = true;
        }
      });

    } catch (errLote) {
      lote.forEach(function(reg) {
        reg.statusCorrecao = 'ERRO';
        reg.erro = 'Erro na correção por IA: ' + errLote.message;
        reg.bloqueiaTurma = true;
      });
    }
  }
}


/************************************************************
- BUSCAR NOME/TURMA DIRETAMENTE NO FORMS
 ************************************************************/

function buscarRespostaPorTitulo_(resp, titulo) {
  var alvo = normalizarTexto(titulo);

  if (!alvo) return '';

  var irs = resp.getItemResponses();

  for (var i = 0; i < irs.length; i++) {
    var nome = normalizarTexto(
      irs[i].getItem().getTitle()
    );

    if (nome === alvo) {
      return String(irs[i].getResponse() || '').trim();
    }
  }

  return '';
}


/************************************************************
- REGISTRO DE ERROS
 ************************************************************/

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


/************************************************************
- REMOVER ENVIOS DUPLICADOS
- Mantém o envio mais recente do mesmo nome.
 ************************************************************/

function deduplicar_(registros) {
  var porNome = {};

  registros.forEach(function(r) {
    var k = normalizarTexto(r.nome);

    if (!k) return;

    porNome[k] = (porNome[k] || 0) + 1;
  });

  var ultimos = {};

  registros.forEach(function(r) {
    var k = normalizarTexto(r.nome);

    if (!k || porNome[k] < 2) return;

    if (
      !ultimos[k] ||
      r.timestampMs > ultimos[k].timestampMs
    ) {
      ultimos[k] = r;
    }
  });

  var mantidos = [];
  var duplicados = [];

  registros.forEach(function(r) {
    var k = normalizarTexto(r.nome);

    if (!k || porNome[k] < 2 || ultimos[k] === r) {
      mantidos.push(r);
      return;
    }

    r.duplicado = true;
    r.statusCorrecao = 'DUPLICADO';
    r.statusPdf = 'DUPLICADO';
    r.notaObjetiva = '';
    r.notaDiscursiva = '';
    r.notaFinal = '';
    r.pdfUrl = '';
    r.erro = 'Substituído pelo envio mais recente.';

    duplicados.push(r);
  });

  return {
    mantidos: mantidos,
    duplicados: duplicados
  };
}


/************************************************************
- AGRUPAR POR TURMA
 ************************************************************/

function agruparTurmas_(registros) {
  var mapa = {};

  registros.forEach(function(r) {
    if (!r.turma) {
      r.statusCorrecao = 'SEM_TURMA';
      r.statusPdf = 'SEM_TURMA';
      r.erro = 'Turma não preenchida.';
      return;
    }

    var k = normalizarTexto(r.turma);

    if (!mapa[k]) {
      mapa[k] = {
        nome: r.turma,
        alunos: []
      };
    }

    mapa[k].alunos.push(r);
  });

  var grupos = Object.keys(mapa).map(function(k) {
    return mapa[k];
  });

  grupos.sort(function(a, b) {
    return a.nome.localeCompare(b.nome, 'pt-BR');
  });

  return grupos;
}


/************************************************************
- GERAR PDFs
 ************************************************************/

function gerarPdfsPorTurma_(grupos, raiz, cfg) {
  var gerados = 0;
  var bloqueadas = 0;
  var comErro = 0;

  var pastaProva = null;

  grupos.forEach(function(grupo) {
    var bloqueadores = grupo.alunos.filter(function(a) {
      return a.bloqueiaTurma || a.statusCorrecao === 'ERRO';
    });

    if (bloqueadores.length) {
      grupo.alunos.forEach(function(a) {
        a.statusPdf = 'BLOQUEADO_TURMA';
      });

      bloqueadas++;
      return;
    }

    try {
      if (!pastaProva) {
        pastaProva = obterOuCriarSubpasta_(
          raiz,
          sanitizarNome_(cfg.NOME_PROVA)
        );
      }

      var pastaTurma = obterOuCriarSubpasta_(
        pastaProva,
        sanitizarNome_(grupo.nome)
      );

      var html = montarHtmlPdf_(
        cfg.NOME_PROVA,
        grupo.nome,
        grupo.alunos
      );

      var arquivo = criarPdf_(
        pastaTurma,
        'Respostas_' + sanitizarNome_(grupo.nome) + '.pdf',
        html
      );

      grupo.alunos.forEach(function(a) {
        a.statusPdf = 'GERADO';
        a.pdfUrl = arquivo.getUrl();
      });

      gerados++;

    } catch (e) {
      grupo.alunos.forEach(function(a) {
        a.statusPdf = 'ERRO';
        a.erro = 'Erro ao gerar PDF: ' + e.message;
      });

      comErro++;
    }
  });

  return {
    gerados: gerados,
    bloqueadas: bloqueadas,
    comErro: comErro
  };
}


/************************************************************
- DRIVE
 ************************************************************/

function obterPastaRaiz_(cfg) {
  if (cfg.PASTA_RAIZ_ID) {
    try {
      return DriveApp.getFolderById(cfg.PASTA_RAIZ_ID);
    } catch (e) {
      throw new Error('PASTA_RAIZ_ID inválido.');
    }
  }

  var pastas = DriveApp.getFoldersByName('Provas Corrigidas');

  if (pastas.hasNext()) {
    return pastas.next();
  }

  return DriveApp.createFolder('Provas Corrigidas');
}


function obterOuCriarSubpasta_(pai, nome) {
  var pastas = pai.getFoldersByName(nome);

  if (pastas.hasNext()) {
    return pastas.next();
  }

  return pai.createFolder(nome);
}


function criarPdf_(pasta, nome, html) {
  var blob = Utilities.newBlob(
    html,
    MimeType.HTML,
    'documento.html'
  ).getAs(MimeType.PDF);

  blob.setName(nome);

  var existentes = pasta.getFilesByName(nome);

  while (existentes.hasNext()) {
    existentes.next().setTrashed(true);
  }

  return pasta.createFile(blob);
}


/************************************************************
- HTML DO PDF
 ************************************************************/

function montarHtmlPdf_(nomeProva, turma, alunos) {
  var lista = alunos.slice().sort(function(a, b) {
    return a.nome.localeCompare(b.nome, 'pt-BR');
  });

  var linhas = '';

  lista.forEach(function(a, i) {
    linhas +=
      '<tr>' +
      '<td>' + (i + 1) + '</td>' +
      '<td>' + escaparHtml_(a.nome) + '</td>' +
      '<td class="nota">' + formatarNota_(a.notaFinal) + '</td>' +
      '</tr>';
  });

  var data = Utilities.formatDate(
    new Date(),
    Session.getScriptTimeZone(),
    'dd/MM/yyyy HH:mm'
  );

  return `
  <!DOCTYPE html>
  <html>
  <head>
    <meta charset="utf-8">
    <style>
      @page {
        size: A4;
        margin: 18mm;
      }

      body {
        font-family: Arial, Helvetica, sans-serif;
        color: #111;
        font-size: 12pt;
      }

      h1 {
        font-size: 18pt;
        margin-bottom: 4px;
      }

      h2 {
        font-size: 13pt;
        font-weight: normal;
        margin-bottom: 16px;
      }

      table {
        width: 100%;
        border-collapse: collapse;
      }

      th, td {
        border-bottom: 1px solid #ccc;
        padding: 7px 6px;
        text-align: left;
      }

      th {
        background: #f2f2f2;
      }

      .nota {
        text-align: right;
        font-weight: bold;
      }

      .rodape {
        margin-top: 18px;
        font-size: 9pt;
        color: #666;
      }
    </style>
  </head>

  <body>
    <h1>${escaparHtml_(nomeProva)}</h1>
    <h2>Turma: ${escaparHtml_(turma)}</h2>

    <table>
      <thead>
        <tr>
          <th>#</th>
          <th>Nome do aluno</th>
          <th style="text-align:right">Nota final</th>
        </tr>
      </thead>

      <tbody>
        ${linhas}
      </tbody>
    </table>

    <div class="rodape">
      Total de alunos: ${lista.length}
      &middot;
      Gerado em ${data}
    </div>
  </body>
  </html>
  `;
}


/************************************************************
- GRAVAR RESULTADOS
 ************************************************************/

function gravarResultado_(sheet, row, cols, r) {
  if (cols.NOTA_OBJETIVA) {
    sheet.getRange(row, cols.NOTA_OBJETIVA)
      .setValue(r.notaObjetiva);
  }

  if (cols.NOTA_DISCURSIVAS) {
    sheet.getRange(row, cols.NOTA_DISCURSIVAS)
      .setValue(r.notaDiscursiva);
  }

  if (cols.NOTA_FINAL) {
    sheet.getRange(row, cols.NOTA_FINAL)
      .setValue(r.notaFinal);
  }

  if (cols.STATUS_CORRECAO) {
    sheet.getRange(row, cols.STATUS_CORRECAO)
      .setValue(r.statusCorrecao);
  }

  if (cols.STATUS_PDF) {
    sheet.getRange(row, cols.STATUS_PDF)
      .setValue(r.statusPdf);
  }

  if (cols.PDF_URL) {
    sheet.getRange(row, cols.PDF_URL)
      .setValue(r.pdfUrl);
  }

  if (cols.ERRO_LOG) {
    sheet.getRange(row, cols.ERRO_LOG)
      .setValue(r.erro || '');
  }
}


/************************************************************
- RESUMO
 ************************************************************/

function montarResumo_(r) {
  var msg = 'Processamento concluído!\n\n';

  msg += 'Respostas no Forms: ' + r.respostasForm + '\n';
  msg += 'Linhas na planilha: ' + r.linhasPlanilha + '\n';
  msg += 'Respostas associadas: ' + r.casadas + '\n';

  msg += 'PDFs gerados: ' + r.pdfsGerados + '\n';
  msg += 'Turmas: ' + r.turmas + '\n';

  if (r.duplicados) {
    msg += 'Duplicados ignorados: ' + r.duplicados + '\n';
  }

  if (r.pendentes) {
    msg += 'Pendências: ' + r.pendentes + '\n';
  }

  if (r.errosAlunos) {
    msg += 'Alunos com erro: ' + r.errosAlunos + '\n';
  }

  if (r.turmasBloqueadas) {
    msg += 'Turmas bloqueadas: ' + r.turmasBloqueadas + '\n';
  }

  if (r.turmasComErro) {
    msg += 'Turmas com erro: ' + r.turmasComErro + '\n';
  }

  msg += '\nPasta do Drive:\n' + r.paiUrl;

  return msg;
}


/************************************************************
- UTILITÁRIOS
 ************************************************************/

function normalizarFormId_(valor) {
  var v = String(valor || '').trim();

  if (!v) {
    throw new Error('FORM_ID não preenchido na CONFIG.');
  }

  var m = v.match(/\/d\/([a-zA-Z0-9_-]+)/);

  if (m) return m[1];

  if (/^[a-zA-Z0-9_-]{20,}$/.test(v)) {
    return v;
  }

  throw new Error('FORM_ID inválido.');
}


function normalizarTipo_(valor) {
  var t = normalizarTexto(valor).replace(/[^a-z]/g, '');

  if (t === 'multipla' || t === 'multiplaescolha') {
    return 'MULTIPLA';
  }

  if (
    t === 'certoerrado' ||
    t === 'verdadeirofalso' ||
    t === 'vf'
  ) {
    return 'CERTOERRADO';
  }

  if (t === 'grade' || t === 'matriz') {
    return 'GRADE';
  }

  if (
    t === 'discursiva' ||
    t === 'paragrafo' ||
    t === 'textolongo'
  ) {
    return 'DISCURSIVA';
  }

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

  var s = String(valor || '')
    .trim()
    .replace(',', '.');

  if (!s) return NaN;

  var n = Number(s);

  return isNaN(n) ? NaN : n;
}


function arredondar2_(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}


function formatarNota_(v) {
  if (v === '' || v == null || isNaN(Number(v))) {
    return '—';
  }

  // Proteção final para o PDF.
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

  if (!s) s = 'Turma';

  return s.substring(0, 100);
}


function alerta(mensagem) {
  try {
    SpreadsheetApp.getUi().alert(mensagem);
  } catch (e) {
    Logger.log(mensagem);
  }
}