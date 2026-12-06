/************************************************************
 * 03_CorrecaoIA.gs
 * Correção objetiva e correção discursiva em lotes via Gemini
 ************************************************************/

function prepararRegistroObjetiva_(resp, linha, gabarito, maxDisc, cfg) {
  var itemResponses = resp.getItemResponses();
  var porId = {};

  itemResponses.forEach(function(ir) {
    porId[ir.getItem().getId()] = ir;
  });

  var nome = linha.nomeSheet || buscarRespostaPorTitulo_(resp, cfg.COLUNA_NOME);
  var turma = linha.turmaSheet || buscarRespostaPorTitulo_(resp, cfg.COLUNA_TURMA);

  nome = String(nome || '').replace(/\s+/g, ' ').trim();
  turma = String(turma || '').replace(/\s+/g, ' ').trim();

  var notaObjetiva = 0;

  gabarito.forEach(function(q) {
    if (q.tipo === 'DISCURSIVA') return;

    var ir = porId[q.itemId];
    if (!ir) return;

    var resposta = ir.getResponse();

    if (q.tipo === 'MULTIPLA' || q.tipo === 'CERTOERRADO') {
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

        if (obtido && normalizarTexto(obtido) === normalizarTexto(esperado)) {
          acertos++;
        }
      });

      if (rows.length) {
        notaObjetiva += q.pontos * acertos / rows.length;
      }
    }
  });

  notaObjetiva = Math.min(10, arredondar2_(notaObjetiva));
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


function corrigirDiscursivasEmLotes_(pendentes, gabarito, maxDisc, tamanhoLote) {
  var apiKey = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');

  if (!apiKey) {
    throw new Error('GEMINI_API_KEY não configurada nas propriedades do script.');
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
            respostaAluno: ir ? String(ir.getResponse() || '').trim() : ''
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

É PROIBIDO atribuir notas como: 0.2, 0.3, 0.7, 1.2, 1.5, 2.0 ou qualquer outro valor.

CRITÉRIOS:
- Avalie o conteúdo e o significado, aceitando sinônimos e explicações equivalentes.
- Não desconte por erros gramaticais, exceto quando impedirem compreensão.
- Avalie somente o que cada aluno respondeu, identificando-o rigorosamente pelo "alunoId".

Retorne SOMENTE JSON válido neste formato exato:
{
  "resultados": [
    {
      "alunoId": 2,
      "correcoes": [
        { "questaoId": 1, "nota": 1.0, "justificativa": "Resposta correta." },
        { "questaoId": 2, "nota": 0.5, "justificativa": "Resposta parcialmente correta." }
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
        parts: [{ text: prompt }]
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
        headers: { 'x-goog-api-key': apiKey },
        payload: JSON.stringify(payload),
        muteHttpExceptions: true
      });

      var http = response.getResponseCode();
      var textoResposta = response.getContentText();

      if (http < 200 || http >= 300) {
        throw new Error('Gemini retornou HTTP ' + http + ': ' + textoResposta.substring(0, 400));
      }

      var dados = JSON.parse(textoResposta);
      if (!dados.candidates || !dados.candidates.length || !dados.candidates[0].content) {
        throw new Error('Resposta vazia do Gemini.');
      }

      var texto = dados.candidates[0].content.parts
        .map(function(p) { return p.text || ''; })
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

            if (!corr) throw new Error('Correção ausente para a questão ' + qId);

            var nota = Number(corr.nota);
            if (isNaN(nota)) throw new Error('Nota inválida para a questão ' + qId);

            // Normalização obrigatória: 0 | 0.5 | 1
            nota = Math.max(0, Math.min(1, nota));
            if (nota >= 0.75) nota = 1;
            else if (nota >= 0.25) nota = 0.5;
            else nota = 0;

            total += nota;
          });

          reg.notaDiscursiva = Math.min(maxDisc, arredondar2_(total));
          reg.notaFinal = arredondar2_(Math.min(10, reg.notaObjetiva + reg.notaDiscursiva));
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