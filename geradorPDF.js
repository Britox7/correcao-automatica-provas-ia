/************************************************************
 * 04_GeradorPDF.gs
 * Agrupamento por turma, template HTML e exportação para o Drive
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
      mapa[k] = { nome: r.turma, alunos: [] };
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
        pastaProva = obterOuCriarSubpasta_(raiz, sanitizarNome_(cfg.NOME_PROVA));
      }

      var pastaTurma = obterOuCriarSubpasta_(pastaProva, sanitizarNome_(grupo.nome));
      var html = montarHtmlPdf_(cfg.NOME_PROVA, grupo.nome, grupo.alunos);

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

  return { gerados: gerados, bloqueadas: bloqueadas, comErro: comErro };
}


function obterPastaRaiz_(cfg) {
  if (cfg.PASTA_RAIZ_ID) {
    try {
      return DriveApp.getFolderById(cfg.PASTA_RAIZ_ID);
    } catch (e) {
      throw new Error('PASTA_RAIZ_ID inválido.');
    }
  }

  var pastas = DriveApp.getFoldersByName('Provas Corrigidas');
  if (pastas.hasNext()) return pastas.next();

  return DriveApp.createFolder('Provas Corrigidas');
}


function obterOuCriarSubpasta_(pai, nome) {
  var pastas = pai.getFoldersByName(nome);
  if (pastas.hasNext()) return pastas.next();

  return pai.createFolder(nome);
}


function criarPdf_(pasta, nome, html) {
  var blob = Utilities.newBlob(html, MimeType.HTML, 'documento.html').getAs(MimeType.PDF);
  blob.setName(nome);

  var existentes = pasta.getFilesByName(nome);
  while (existentes.hasNext()) {
    existentes.next().setTrashed(true);
  }

  return pasta.createFile(blob);
}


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

  var data = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'dd/MM/yyyy HH:mm');

  return `
  <!DOCTYPE html>
  <html>
  <head>
    <meta charset="utf-8">
    <style>
      @page { size: A4; margin: 18mm; }
      body { font-family: Arial, Helvetica, sans-serif; color: #111; font-size: 12pt; }
      h1 { font-size: 18pt; margin-bottom: 4px; }
      h2 { font-size: 13pt; font-weight: normal; margin-bottom: 16px; }
      table { width: 100%; border-collapse: collapse; }
      th, td { border-bottom: 1px solid #ccc; padding: 7px 6px; text-align: left; }
      th { background: #f2f2f2; }
      .nota { text-align: right; font-weight: bold; }
      .rodape { margin-top: 18px; font-size: 9pt; color: #666; }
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
      <tbody>${linhas}</tbody>
    </table>
    <div class="rodape">
      Total de alunos: ${lista.length} &middot; Gerado em ${data}
    </div>
  </body>
  </html>
  `;
}