<?php

namespace App\Model\Call;

use Illuminate\Database\Capsule\Manager as DB;

/**
 * OUTGOING — query homologada em produção (2026-05-22).
 *
 * Espelha o mesmo SQL canônico de:
 *   - ez-call-report-generate/src/controllers/CallController.js (getOutgoingCalls)
 *   - ez-call-stats/src/Stats.js (dadosChamadasOriginadasPorRamal, como subquery)
 *
 * Invariantes que NÃO podem mudar sem re-homologar:
 *   1. Dedup por (linkedid, src, dst): uma linha por chamada lógica, não por perna do dial.
 *   2. JOIN asterisk.devices com COLLATE utf8mb4_unicode_ci no lado direito (cdr_logs é general_ci).
 *   3. WHERE src NOT LIKE 'DISC%' (descarta canais Local/DISCARD do Asterisk).
 *   4. LENGTH(src) = LENGTH(Device.id) (src é ramal interno, mesmo tamanho do device).
 *   5. LENGTH(dst) > LENGTH(Device.id) (dst é número externo, mais longo que ramal).
 *   6. disposition prioriza ANSWERED > BUSY > CONGESTION > NO ANSWER (NÃO trocar a ordem
 *      dos WHEN — `answered` depende disso).
 *   7. duration = TIMESTAMPDIFF wall-clock entre a 1ª calldate e a última (calldate+duration),
 *      NÃO soma de durations das pernas.
 *   8. billsec = MAX (perna efetivamente atendida), NÃO soma.
 */
class OutgoingCall extends ExtendedAsteriskCall
{

  //mapeando os campos
  public static $defaultFields = [
    'type' => "'OUTGOING' AS type",
    'uniqueid' => 'MIN(uniqueid) AS uniqueid',
    'linkedid' => 'linkedid',
    'queue_id' => 'NULL AS queue_id',
    'calldate' => 'MIN(calldate) AS calldate',
    'src' => 'src',
    'dst' => 'dst',
    'extension' => 'src AS extension',
    'answered' => "(CASE WHEN MAX(CASE WHEN disposition = 'ANSWERED' THEN 1 ELSE 0 END) = 1 THEN 1 ELSE 0 END) AS answered",
    'disposition' => "(CASE
        WHEN MAX(CASE WHEN disposition = 'ANSWERED' THEN 1 ELSE 0 END) = 1 THEN 'ANSWERED'
        WHEN MAX(CASE WHEN disposition = 'BUSY' THEN 1 ELSE 0 END) = 1 THEN 'BUSY'
        WHEN MAX(CASE WHEN disposition = 'CONGESTION' THEN 1 ELSE 0 END) = 1 THEN 'CONGESTION'
        WHEN MAX(CASE WHEN disposition = 'NO ANSWER' THEN 1 ELSE 0 END) = 1 THEN 'NO ANSWER'
        ELSE MAX(disposition)
      END) AS disposition",
    'duration' => "TIMESTAMPDIFF(SECOND, MIN(calldate), MAX(DATE_ADD(calldate, INTERVAL duration SECOND))) AS duration",
    'billsec' => 'MAX(billsec) AS billsec'
  ];


  /**
   * Method buildQuery
   * Build the query for outgoing calls
   * @param array $options An array of options to filter the outgoing calls.
   * @param array $fields An array of fields to wrap in the query.
   * @return \Illuminate\Database\Eloquent\Builder
   */
  public static function buildQuery(array $options = [], array $fields = null)
  {

    $model = self::getModel();
    $defOptions = array(
      'date_start'  => date('Y-m-d'),
      'date_end'    => date('Y-m-d'),
      'time_start' => '00:00:00',
      'time_end' => '23:59:59',
    );

    $options        = array_filter($options);
    $options        = array_merge($defOptions, $options);

    $date_start     = $options['date_start'];
    $date_end       = (isset($options['date_end'])) ? $options['date_end'] : $options['date_start'];
    $time_start     = $options['time_start'];
    $time_end       = $options['time_end'];

    // Concatena data e hora para formar o datetime completo
    $datetime_start = $date_start . ' ' . $time_start;
    $datetime_end = $date_end . ' ' . $time_end;


    // Usa os campos padrão se $wrapFields estiver vazio
    $fieldsToUse = !empty($fields) ? $fields : array_values(self::$defaultFields);
    $wrapFields = self::wrapFields($fieldsToUse);


    return $model::select($wrapFields)
      ->join('asterisk.devices AS Device', DB::raw('Device.id COLLATE utf8mb4_unicode_ci'), '=', DB::raw('src'))
      ->whereBetween('calldate', [$datetime_start, $datetime_end])
      ->where('dcontext', 'like', 'encaminhamento-%')
      ->whereRaw("src NOT LIKE 'DISC%'")
      ->whereRaw('LENGTH(src) = LENGTH(Device.id)')
      ->whereRaw('LENGTH(dst) > LENGTH(Device.id)')
      ->groupBy('linkedid', 'src', 'dst')
      ->orderByRaw('MIN(calldate)');
  }
}
