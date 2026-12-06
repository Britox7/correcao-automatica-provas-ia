/************************************************************
 * 01_Config.gs
 * Configurações globais, menu e gerenciamento de CONFIG/GABARITO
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
 * MENU DA PLANILHA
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
 * ABA CONFIG
 ************************************************************/

function garantirConfigCompleta(ss) {
  var sheet = ss.getSheetByName(CONFIG_SHEET);

  if (!sheet) {
    sheet = ss.insertSheet(CONFIG_SHEET);
  }

  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, 2).setValues([['CHAVE', 'VALOR']]);
  }

  var valores = sheet.getRange(1, 1, Math.max(sheet.getLastRow(), 1), 2).getValues();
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
  var valores = sheet.getRange(1, 1, sheet.getLastRow(), 2).getValues();
  var cfg = {};

  for (var i = 1; i < valores.length; i++) {
    var chave = String(valores[i][0]).trim().toUpperCase();
    if (!chave) continue;
    cfg[chave] = String(valores[i][1] == null ? '' : valores[i][1]).trim();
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
  var valores = sheet.getRange(1, 1, sheet.getLastRow(), 2).getValues();
  var alvo = String(chave).trim().toUpperCase();

  for (var i = 1; i < valores.length; i++) {
    if (String(valores[i][0]).trim().toUpperCase() === alvo) {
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
 * ABA GABARITO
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

  var dados = sheet.getRange(2, 1, sheet.getLastRow() - 1, 4).getValues();
  var resultado = [];
  var vistos = {};

  dados.forEach(function(linha, i) {
    var titulo = String(linha[0] || '').trim();
    if (!titulo) return;

    var tipo = normalizarTipo_(linha[1]);
    var resposta = String(linha[2] || '').trim();
    var pontos = paraNumero_(linha[3]);

    if (!tipo) {
      throw new Error('Tipo inválido na linha ' + (i + 2) + ' do GABARITO.');
    }

    // Discursivas valem obrigatoriamente 1 ponto
    if (tipo === 'DISCURSIVA') {
      pontos = 1;
    } else if (isNaN(pontos) || pontos <= 0) {
      throw new Error('Pontos inválidos na linha ' + (i + 2) + ' do GABARITO.');
    }

    if ((tipo === 'MULTIPLA' || tipo === 'CERTOERRADO') && !resposta) {
      throw new Error('Informe a resposta correta na linha ' + (i + 2));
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
        throw new Error('A resposta de GRADE precisa ser um JSON válido: ' + titulo);
      }
    }

    resultado.push(obj);
  });

  if (!resultado.length) {
    throw new Error('Nenhuma questão encontrada no GABARITO.');
  }

  return resultado;
}