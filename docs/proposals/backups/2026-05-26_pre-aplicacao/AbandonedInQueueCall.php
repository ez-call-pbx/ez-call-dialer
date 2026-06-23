<?php

namespace App\Model\Call;

use App\Model\AsteriskCdr\CdrLog;
use App\Model\AsteriskCdr\CdrRecent;

use Illuminate\Database\Capsule\Manager as DB;

class AbandonedInQueueCall extends ExtendedAsteriskCall
{

  // public static $defaultFields = [
  //   "'ABANDONEDINQUEUE' AS type",
  //   'uniqueid',
  //   'linkedid',
  //   'queue_id',
  //   'calldate',
  //   "NULL AS src",
  //   'src AS dst',
  //   "NULL AS extension",
  //   "0 AS answered",
  //   "'NO ANSWER' AS disposition",
  //   'duration',
  //   "'0' AS billsec"
  // ];

  //mapeando os campos
  public static $defaultFields = [
    'type' => "'ABANDONEDINQUEUE' AS type",
    'uniqueid' => 'uniqueid',
    'linkedid' => 'linkedid',
    'queue_id' => 'queue_id',
    'calldate' => 'calldate',
    'src' => "NULL AS src",
    'dst' => 'src as dst',
    'extension' => 'NULL as extension',
    'answered' => "0 AS answered",
    'disposition' => "'NO ANSWER' AS disposition",
    'duration' => 'duration',
    'billsec' => "'0' AS billsec"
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

    // Primeira Subconsulta (call_durations)
    $callDurations = $model::select([
      'uniqueid',
      'linkedid',
      'src',
      DB::raw('dst AS queue_id'),
      DB::raw('MIN(calldate) AS start_time'),
      DB::raw('MAX(calldate + INTERVAL duration SECOND) AS end_time'),
      DB::raw('SUM(duration) AS total_duration'),
      DB::raw('COUNT(*) AS call_attempts'),
    ])
      ->where('lastapp', 'Queue')
      ->whereBetween('calldate', [$datetime_start, $datetime_end])
      ->groupBy('linkedid', 'dst', 'src');

    // Segunda Subconsulta (no_answered_calls)
    $noAnsweredCalls = $model::from(DB::raw("({$callDurations->toSql()}) as cd"))
      ->mergeBindings($callDurations->getQuery())
      ->select([
        'cd.src',
        'cd.uniqueid',
        'cd.linkedid',
        'cd.queue_id',
        DB::raw('cd.start_time AS calldate'),
        DB::raw('TIMESTAMPDIFF(SECOND, cd.start_time, cd.end_time) AS duration')
      ])
      ->whereNotExists(function ($query) use ($datetime_start, $datetime_end) {
        $query->select(DB::raw(1))
          ->from('cdr_logs as cr')
          ->whereRaw('cr.linkedid = cd.linkedid')
          ->whereRaw('cr.src = cd.src')
          ->where('cr.lastapp', 'Dial')
          ->where('cr.disposition', 'ANSWERED')
          ->whereBetween('cr.calldate', [$datetime_start, $datetime_end]);
      });

    // Consulta Final usando Eloquent
    return $model::from(DB::raw("({$noAnsweredCalls->toSql()}) as no_answered_calls"))
      ->mergeBindings($noAnsweredCalls->getQuery())
      ->select($wrapFields)
      ->whereBetween('calldate', [$datetime_start, $datetime_end])
      ->orderBy('queue_id');
  }
}
