<?php

namespace App\Model\Call;

use Illuminate\Database\Capsule\Manager as DB;

class AnsweredInQueueCall extends ExtendedAsteriskCall
{

  //mapeando os campos
  public static $defaultFields = [
    'type' => "'ANSWEREDINQUEUE' as type",
    'uniqueid' => 'r.uniqueid',
    'linkedid' => 'r.linkedid',
    'queue_id' => 'f.queue_id',
    'calldate' => 'f.start_time as calldate',
    'src' => 'r.dst as src',
    'dst' => 'r.src as dst',
    'extension' => 'r.dst as extension',
    'answered' => "'1' as answered",
    'disposition' => "'ANSWERED' as disposition",
    'duration' => 'SUM(f.duration + f.total_call_time) as duration',
    'billsec' => 'SUM(CASE WHEN r.disposition = \'ANSWERED\' THEN r.billsec ELSE 0 END) as billsec'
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


    // Primeira subconsulta usando Eloquent Model
    $chamadasAtendidasFila = $model::select([
      'linkedid',
      DB::raw('dst AS queue_id'),
      DB::raw('MIN(calldate) AS start_time'),
      DB::raw('MAX(calldate) AS end_time'),
      DB::raw('TIMESTAMPDIFF(SECOND, MIN(calldate), MAX(calldate)) AS total_call_time'),
      DB::raw('MAX(CASE WHEN disposition = \'ANSWERED\' THEN duration ELSE 0 END) AS duration'),
    ])
      ->whereColumn('uniqueid', 'linkedid')
      //!IMPORTANT: COLLATE utf8mb4_unicode_ci é necessário para evitar o erro 1055
      ->whereRaw('lastapp COLLATE utf8mb4_unicode_ci = \'Queue\'')
      ->whereRaw('dcontext COLLATE utf8mb4_unicode_ci = \'ext-queues\'')
      ->whereBetween('calldate', [$datetime_start, $datetime_end])
      ->groupBy('linkedid', 'dst');

    // Consulta final usando o modelo CdrLog
    return $model::from(DB::raw("({$chamadasAtendidasFila->toSql()}) as f"))
      ->mergeBindings($chamadasAtendidasFila->getQuery())
      ->join('cdr_logs as r', 'f.linkedid', '=', 'r.linkedid')
      ->where('r.dcontext', 'LIKE', 'from%')
      ->where('r.disposition', 'ANSWERED')
      ->whereBetween('r.calldate', [$datetime_start, $datetime_end])
      ->select($wrapFields)
      ->groupBy('f.linkedid', 'f.queue_id', 'f.start_time', 'r.src', 'r.dst', 'r.dst')
      ->orderBy('start_time');

    // Retornar o builder da consulta final
    return $finalQuery;
  }
}
