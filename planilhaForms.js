/************************************************************
 * 02_PlanilhaForms.gs
 * Leitura do Google Forms, manipulação da planilha e deduplicação
 ************************************************************/

function obterAbaRespostas(ss) {
  var sheets = ss.getSheets();

  for (var i = 0; i < sheets.length; i++) {
    var sh = sheets[i];
    if (sh.getName() === CONFIG_SHEET || sh.getName() === GABARITO_SHEET) continue;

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
    if (nome.indexOf('resposta') >= 0 || nome.indexOf('formulario') >= 0) {
      if (sheets[j].getName() !== CONFIG_SHEET && sheets[j].getName() !== GABARITO_SHEET) {
        return sheets[j];
      }
    }
  }

  throw new Error('Não foi encontrada a aba de respostas do Forms.');
}


function getHeaders_(sheet) {
  return sheet.getRange(1, 1, 1, Math.max(sheet.getLastColumn(), 1)).getValues()[0];
}


function garantirColunasSaida(sheet) {
  var headers = getHeaders_(sheet);
  var next = sheet.getLastColumn();
  var map = {};

  OUTPUT_HEADERS.forEach(function(h) {
    var col = obterColunaPorNome_(headers, h);

    if (!col) {
      next++;
      sheet.getRange(1, next).setValue(h).setFontWeight('bold');
      headers[next - 1] = h;
      col = next;
    }

    map[h] = col;
  });

  SpreadsheetApp.flush();
  return map;
}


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

  var disc = obterColunaPorNome_(headers, cfg.COLUNA_DISCURSIVAS);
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
    if (normalizarTexto(headers[i]) === alvo) return i + 1;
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


function lerLinhasPlanilha_(sheet, col, colSaida) {
  if (sheet.getLastRow() < 2) return [];

  var dados = sheet.getRange(2, 1, sheet.getLastRow() - 1, sheet.getLastColumn()).getValues();
  var linhas = [];

  dados.forEach(function(row, i) {
    var ts = row[col.timestampCol - 1];
    var nome = String(row[col.nomeCol - 1] || '').trim();
    var turma = String(row[col.turmaCol - 1] || '').trim();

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

      var diff = Math.abs(l.timestamp.getTime() - ts);
      if (diff < menorDist) {
        menorDist = diff;
        melhor = l;
      }
    });

    if (melhor && menorDist <= 120000) {
      usadas[melhor.rowIndex] = true;
      pares.push({ resp: resp, linha: melhor });
    } else {
      semLinha.push(resp);
    }
  });

  linhas.forEach(function(l) {
    if (!usadas[l.rowIndex]) semResposta.push(l);
  });

  return {
    pares: pares,
    semLinha: semLinha,
    semResposta: semResposta
  };
}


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
      throw new Error('Pergunta não encontrada no Forms: ' + q.titulo);
    }
    if (encontrados.length > 1) {
      throw new Error('Pergunta ambígua no Forms: ' + q.titulo);
    }

    q.item = encontrados[0].item;
    q.itemId = encontrados[0].id;
    q.itemTipo = encontrados[0].tipo;

    if (q.tipo === 'DISCURSIVA') {
      if (q.itemTipo !== FormApp.ItemType.TEXT && q.itemTipo !== FormApp.ItemType.PARAGRAPH_TEXT) {
        throw new Error('A questão discursiva não é de texto: ' + q.titulo);
      }
    }

    if (q.tipo === 'GRADE' && q.itemTipo !== FormApp.ItemType.GRID) {
      throw new Error('Questão GRADE não corresponde a uma grade do Forms: ' + q.titulo);
    }

    if (q.tipo === 'MULTIPLA' || q.tipo === 'CERTOERRADO') {
      if (q.itemTipo !== FormApp.ItemType.MULTIPLE_CHOICE && q.itemTipo !== FormApp.ItemType.LIST) {
        throw new Error('Questão objetiva incompatível: ' + q.titulo);
      }
    }
  });
}


function buscarRespostaPorTitulo_(resp, titulo) {
  var alvo = normalizarTexto(titulo);
  if (!alvo) return '';

  var irs = resp.getItemResponses();
  for (var i = 0; i < irs.length; i++) {
    if (normalizarTexto(irs[i].getItem().getTitle()) === alvo) {
      return String(irs[i].getResponse() || '').trim();
    }
  }
  return '';
}


function deduplicar_(registros) {
  var porNome = {};
  registros.forEach(function(r) {
    var k = normalizarTexto(r.nome);
    if (k) porNome[k] = (porNome[k] || 0) + 1;
  });

  var ultimos = {};
  registros.forEach(function(r) {
    var k = normalizarTexto(r.nome);
    if (!k || porNome[k] < 2) return;
    if (!ultimos[k] || r.timestampMs > ultimos[k].timestampMs) {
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

  return { mantidos: mantidos, duplicados: duplicados };
}


function gravarResultado_(sheet, row, cols, r) {
  if (cols.NOTA_OBJETIVA) sheet.getRange(row, cols.NOTA_OBJETIVA).setValue(r.notaObjetiva);
  if (cols.NOTA_DISCURSIVAS) sheet.getRange(row, cols.NOTA_DISCURSIVAS).setValue(r.notaDiscursiva);
  if (cols.NOTA_FINAL) sheet.getRange(row, cols.NOTA_FINAL).setValue(r.notaFinal);
  if (cols.STATUS_CORRECAO) sheet.getRange(row, cols.STATUS_CORRECAO).setValue(r.statusCorrecao);
  if (cols.STATUS_PDF) sheet.getRange(row, cols.STATUS_PDF).setValue(r.statusPdf);
  if (cols.PDF_URL) sheet.getRange(row, cols.PDF_URL).setValue(r.pdfUrl);
  if (cols.ERRO_LOG) sheet.getRange(row, cols.ERRO_LOG).setValue(r.erro || '');
}